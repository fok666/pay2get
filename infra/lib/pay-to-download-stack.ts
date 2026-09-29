import * as path from "node:path";
import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as ddb from "aws-cdk-lib/aws-dynamodb";
import * as lambdaNode from "aws-cdk-lib/aws-lambda-nodejs";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as apigw from "aws-cdk-lib/aws-apigatewayv2";
import * as apigwIntegrations from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as apigwAuthorizers from "aws-cdk-lib/aws-apigatewayv2-authorizers";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as logs from "aws-cdk-lib/aws-logs";

const LAMBDA_DIR = path.join(__dirname, "..", "lambda");

export class PayToDownloadStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // ---------------------------------------------------------------------
    // Data layer — DynamoDB on-demand (PAY_PER_REQUEST): no capacity to
    // provision, no cost while idle, scales to zero automatically.
    // ---------------------------------------------------------------------
    const offersTable = new ddb.Table(this, "OffersTable", {
      partitionKey: { name: "offerId", type: ddb.AttributeType.STRING },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY, // PoC: destroy with the stack
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    });

    const ordersTable = new ddb.Table(this, "OrdersTable", {
      partitionKey: { name: "orderId", type: ddb.AttributeType.STRING },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      timeToLiveAttribute: "ttl",
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    });

    // ---------------------------------------------------------------------
    // Storage — private content bucket (never public; access only via
    // short-lived presigned URLs) and public site bucket (behind CloudFront).
    // ---------------------------------------------------------------------
    const contentBucket = new s3.Bucket(this, "ContentBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      cors: [
        {
          allowedMethods: [s3.HttpMethods.PUT],
          allowedOrigins: ["*"], // tighten to the site's CloudFront domain after first deploy
          allowedHeaders: ["*"],
        },
      ],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const siteBucket = new s3.Bucket(this, "SiteBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    // CloudFront distribution is created early so its domain name can be
    // referenced by the Cognito app client's callback/logout URLs below.
    // CloudFront + S3 billing is purely pay-per-request/pay-per-GB: zero
    // traffic means zero serving cost (only negligible storage cost remains).
    const distribution = new cloudfront.Distribution(this, "SiteDistribution", {
      defaultRootObject: "index.html",
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
      },
      errorResponses: [
        { httpStatus: 403, responseHttpStatus: 200, responsePagePath: "/index.html" },
        { httpStatus: 404, responseHttpStatus: 200, responsePagePath: "/index.html" },
      ],
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
    });

    // ---------------------------------------------------------------------
    // Secrets — PayPal REST API credentials. Populate values after deploy:
    //   aws secretsmanager put-secret-value --secret-id <arn> \
    //     --secret-string '{"clientId":"...","clientSecret":"...","apiBase":"https://api-m.sandbox.paypal.com"}'
    // ---------------------------------------------------------------------
    const paypalSecret = new secretsmanager.Secret(this, "PayPalSecret", {
      description: "PayPal REST API client credentials for the pay-to-download PoC",
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      secretObjectValue: {
        clientId: cdk.SecretValue.unsafePlainText("CHANGE_ME"),
        clientSecret: cdk.SecretValue.unsafePlainText("CHANGE_ME"),
        apiBase: cdk.SecretValue.unsafePlainText("https://api-m.sandbox.paypal.com"),
      },
    });

    // ---------------------------------------------------------------------
    // Auth — Cognito user pool for the admin section only. Free tier covers
    // the first 10k/50k MAUs depending on tier; no cost while unused.
    // ---------------------------------------------------------------------
    const userPool = new cognito.UserPool(this, "AdminUserPool", {
      selfSignUpEnabled: false, // admins are provisioned by an operator, not self-service
      signInAliases: { email: true },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const userPoolDomain = userPool.addDomain("AdminUserPoolDomain", {
      cognitoDomain: {
        domainPrefix: `pay2dl-${cdk.Names.uniqueId(this).toLowerCase().slice(-8)}`,
      },
    });

    const userPoolClient = userPool.addClient("AdminSpaClient", {
      generateSecret: false,
      authFlows: { userSrp: true },
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls: [
          `https://${distribution.distributionDomainName}/admin/`,
          "http://localhost:5173/admin/", // local frontend development
        ],
        logoutUrls: [
          `https://${distribution.distributionDomainName}/admin/`,
          "http://localhost:5173/admin/",
        ],
      },
      preventUserExistenceErrors: true,
    });

    // ---------------------------------------------------------------------
    // API — HTTP API (cheaper + lower latency than REST API), pay-per-request,
    // zero idle cost. Lambdas have no provisioned concurrency and no VPC
    // attachment, so they scale to zero between invocations.
    // ---------------------------------------------------------------------
    const commonEnv = {
      OFFERS_TABLE: offersTable.tableName,
      ORDERS_TABLE: ordersTable.tableName,
    };

    const nodeJsFnDefaults: Partial<lambdaNode.NodejsFunctionProps> = {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64, // cheaper + faster cold starts
      memorySize: 256,
      timeout: cdk.Duration.seconds(10),
      bundling: { minify: true, sourceMap: false, target: "node22" },
    };

    const logGroupFor = (id: string) =>
      new logs.LogGroup(this, `${id}Logs`, {
        retention: logs.RetentionDays.TWO_WEEKS,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });

    const offersListFn = new lambdaNode.NodejsFunction(this, "OffersListFn", {
      ...nodeJsFnDefaults,
      entry: path.join(LAMBDA_DIR, "offers-list", "index.ts"),
      environment: commonEnv,
      logGroup: logGroupFor("OffersListFn"),
    });
    offersTable.grantReadData(offersListFn);

    const createOrderFn = new lambdaNode.NodejsFunction(this, "PayPalCreateOrderFn", {
      ...nodeJsFnDefaults,
      entry: path.join(LAMBDA_DIR, "paypal-create-order", "index.ts"),
      environment: { ...commonEnv, PAYPAL_SECRET_ARN: paypalSecret.secretArn },
      logGroup: logGroupFor("PayPalCreateOrderFn"),
    });
    offersTable.grantReadData(createOrderFn);
    ordersTable.grantWriteData(createOrderFn);
    paypalSecret.grantRead(createOrderFn);

    const captureOrderFn = new lambdaNode.NodejsFunction(this, "PayPalCaptureOrderFn", {
      ...nodeJsFnDefaults,
      entry: path.join(LAMBDA_DIR, "paypal-capture-order", "index.ts"),
      environment: { ...commonEnv, PAYPAL_SECRET_ARN: paypalSecret.secretArn, API_BASE_URL: "" },
      logGroup: logGroupFor("PayPalCaptureOrderFn"),
    });
    offersTable.grantReadData(captureOrderFn);
    ordersTable.grantWriteData(captureOrderFn);
    paypalSecret.grantRead(captureOrderFn);

    const downloadFn = new lambdaNode.NodejsFunction(this, "DownloadFn", {
      ...nodeJsFnDefaults,
      entry: path.join(LAMBDA_DIR, "download", "index.ts"),
      environment: { ...commonEnv, CONTENT_BUCKET: contentBucket.bucketName, MAX_DOWNLOADS: "5" },
      logGroup: logGroupFor("DownloadFn"),
    });
    offersTable.grantReadData(downloadFn);
    ordersTable.grantReadWriteData(downloadFn);
    contentBucket.grantRead(downloadFn);

    const adminOffersFn = new lambdaNode.NodejsFunction(this, "AdminOffersFn", {
      ...nodeJsFnDefaults,
      entry: path.join(LAMBDA_DIR, "admin-offers", "index.ts"),
      environment: commonEnv,
      logGroup: logGroupFor("AdminOffersFn"),
    });
    offersTable.grantReadWriteData(adminOffersFn);

    const adminUploadUrlFn = new lambdaNode.NodejsFunction(this, "AdminUploadUrlFn", {
      ...nodeJsFnDefaults,
      entry: path.join(LAMBDA_DIR, "admin-upload-url", "index.ts"),
      environment: { CONTENT_BUCKET: contentBucket.bucketName },
      logGroup: logGroupFor("AdminUploadUrlFn"),
    });
    contentBucket.grantPut(adminUploadUrlFn);

    const httpApi = new apigw.HttpApi(this, "HttpApi", {
      description: "Pay-to-download public + admin API",
      corsPreflight: {
        allowOrigins: ["*"], // tighten to the CloudFront domain after first deploy
        allowMethods: [apigw.CorsHttpMethod.ANY],
        allowHeaders: ["Content-Type", "Authorization"],
      },
    });

    // API_BASE_URL is only known after the API is created; patch the capture
    // Lambda's environment now that we have it.
    captureOrderFn.addEnvironment("API_BASE_URL", httpApi.apiEndpoint);

    // Public routes (registered on both root and /api prefixes)
    const publicRoutes = [
      {
        path: "/offers",
        methods: [apigw.HttpMethod.GET],
        integration: new apigwIntegrations.HttpLambdaIntegration("OffersListIntegration", offersListFn),
      },
      {
        path: "/paypal/orders",
        methods: [apigw.HttpMethod.POST],
        integration: new apigwIntegrations.HttpLambdaIntegration("CreateOrderIntegration", createOrderFn),
      },
      {
        path: "/paypal/orders/capture",
        methods: [apigw.HttpMethod.POST],
        integration: new apigwIntegrations.HttpLambdaIntegration("CaptureOrderIntegration", captureOrderFn),
      },
      {
        path: "/download/{orderId}",
        methods: [apigw.HttpMethod.GET],
        integration: new apigwIntegrations.HttpLambdaIntegration("DownloadIntegration", downloadFn),
      },
    ];

    for (const r of publicRoutes) {
      httpApi.addRoutes(r);
      httpApi.addRoutes({ ...r, path: `/api${r.path}` });
    }

    // ---- Admin routes, protected by the Cognito JWT authorizer ----
    const cognitoAuthorizer = new apigwAuthorizers.HttpUserPoolAuthorizer(
      "AdminAuthorizer",
      userPool,
      { userPoolClients: [userPoolClient] }
    );

    const adminRoutes = [
      {
        path: "/admin/offers",
        methods: [apigw.HttpMethod.GET, apigw.HttpMethod.POST],
        integration: new apigwIntegrations.HttpLambdaIntegration("AdminOffersIntegration", adminOffersFn),
        authorizer: cognitoAuthorizer,
      },
      {
        path: "/admin/offers/{offerId}",
        methods: [apigw.HttpMethod.GET, apigw.HttpMethod.PUT, apigw.HttpMethod.DELETE],
        integration: new apigwIntegrations.HttpLambdaIntegration("AdminOfferIntegration", adminOffersFn),
        authorizer: cognitoAuthorizer,
      },
      {
        path: "/admin/uploads",
        methods: [apigw.HttpMethod.POST],
        integration: new apigwIntegrations.HttpLambdaIntegration("AdminUploadUrlIntegration", adminUploadUrlFn),
        authorizer: cognitoAuthorizer,
      },
    ];

    for (const r of adminRoutes) {
      httpApi.addRoutes(r);
      httpApi.addRoutes({ ...r, path: `/api${r.path}` });
    }

    // Route /api/* on CloudFront to HTTP API to eliminate browser CORS preflight round-trips
    const apiOrigin = new origins.HttpOrigin(
      `${httpApi.httpApiId}.execute-api.${this.region}.${this.urlSuffix}`,
      {
        protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
      }
    );

    distribution.addBehavior("api/*", apiOrigin, {
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
    });

    // ---------------------------------------------------------------------
    // Frontend hosting — the CloudFront distribution + S3 site bucket were
    // created above; deploy the static assets into the bucket now that the
    // API endpoint and Cognito details are available for config injection.
    // ---------------------------------------------------------------------
    new s3deploy.BucketDeployment(this, "DeploySite", {
      sources: [
        s3deploy.Source.asset(path.join(__dirname, "..", "..", "frontend"), {
          exclude: ["admin/config.local.js", "config.local.js"],
        }),
        s3deploy.Source.data(
          "config.js",
          [
            "window.APP_CONFIG = {",
            `  apiBaseUrl: "/api",`,
            `  directApiEndpoint: "${httpApi.apiEndpoint}",`,
            `  paypalClientId: "REPLACE_WITH_PAYPAL_JS_SDK_CLIENT_ID",`,
            "};",
          ].join("\n")
        ),
        s3deploy.Source.data(
          "admin/config.js",
          [
            "window.APP_CONFIG = {",
            `  apiBaseUrl: "/api",`,
            `  directApiEndpoint: "${httpApi.apiEndpoint}",`,
            `  cognitoDomain: "${userPoolDomain.baseUrl()}",`,
            `  cognitoClientId: "${userPoolClient.userPoolClientId}",`,
            `  cognitoRedirectUri: "https://${distribution.distributionDomainName}/admin/",`,
            "};",
          ].join("\n")
        ),
      ],
      destinationBucket: siteBucket,
      distribution,
      distributionPaths: ["/*"],
    });

    // ---------------------------------------------------------------------
    // Outputs
    // ---------------------------------------------------------------------
    new cdk.CfnOutput(this, "SiteUrl", { value: `https://${distribution.distributionDomainName}` });
    new cdk.CfnOutput(this, "AdminUrl", { value: `https://${distribution.distributionDomainName}/admin/` });
    new cdk.CfnOutput(this, "ApiBaseUrl", { value: httpApi.apiEndpoint });
    new cdk.CfnOutput(this, "PayPalSecretArn", { value: paypalSecret.secretArn });
    new cdk.CfnOutput(this, "OffersTableName", { value: offersTable.tableName });
    new cdk.CfnOutput(this, "OrdersTableName", { value: ordersTable.tableName });
    new cdk.CfnOutput(this, "ContentBucketName", { value: contentBucket.bucketName });
    new cdk.CfnOutput(this, "CognitoUserPoolId", { value: userPool.userPoolId });
    new cdk.CfnOutput(this, "CognitoClientId", { value: userPoolClient.userPoolClientId });
    new cdk.CfnOutput(this, "CognitoDomain", { value: userPoolDomain.baseUrl() });
  }
}
