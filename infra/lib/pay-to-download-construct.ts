import * as path from "node:path";
import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as apigw from "aws-cdk-lib/aws-apigatewayv2";
import * as apigwAuthorizers from "aws-cdk-lib/aws-apigatewayv2-authorizers";
import * as apigwIntegrations from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as ddb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as lambdaEventSources from "aws-cdk-lib/aws-lambda-event-sources";
import * as lambdaNode from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as sqs from "aws-cdk-lib/aws-sqs";

const LAMBDA_DIR = path.join(__dirname, "..", "lambda");
const DEFAULT_FRONTEND_DIR = path.join(__dirname, "..", "..", "frontend");

export interface PayToDownloadProps {
  /** Deployment stage label (e.g. "dev", "prod"). Defaults to "dev". */
  readonly stage?: string;
  /** Removal policy for stateful resources (DynamoDB, S3, Cognito, Secrets, Logs). */
  readonly removalPolicy?: cdk.RemovalPolicy;
  /** Deploy static storefront + admin UI via S3/CloudFront. Set false for headless API-only adoption. */
  readonly deployFrontend?: boolean;
  /** Override path to static frontend directory. */
  readonly frontendPath?: string;
  /** Custom Cognito Hosted UI domain prefix. Defaults to a stack-unique prefix. */
  readonly cognitoDomainPrefix?: string;
  /** Bring-your-own PayPal secret construct. */
  readonly paypalSecret?: secretsmanager.ISecret;
  /** Bring-your-own PayPal secret ARN. */
  readonly paypalSecretArn?: string;
  /** Optional explicit PayPal JS SDK client id override exposed by GET /api/config. */
  readonly paypalClientId?: string;
  /** PayPal REST API base URL used when creating the default secret. */
  readonly paypalApiBase?: string;
  /** Maximum downloads allowed per paid order. Defaults to 5. */
  readonly maxDownloads?: number;
  /** Days to retain completed order records (and download access). Defaults to 30. */
  readonly orderRetentionDays?: number;
  /** Hours to retain unpaid CREATED order records. Defaults to 24. */
  readonly pendingOrderRetentionHours?: number;
  /** Maximum upload byte size enforced when signing admin upload URLs. Defaults to 100 MB. */
  readonly maxUploadBytes?: number;
  /** Additional browser origins allowed for API CORS and direct S3 uploads. */
  readonly allowedOrigins?: string[];
  /** Opt-in local development callback/logout URLs for Cognito Hosted UI (default empty). */
  readonly devCallbackUrls?: string[];
  /** API Gateway $default stage rate and burst limits. */
  readonly throttle?: {
    readonly rateLimit: number;
    readonly burstLimit: number;
  };
  /** Optional custom domain + ACM certificate (us-east-1) for CloudFront. */
  readonly customDomain?: {
    readonly domainName: string;
    readonly certificate: acm.ICertificate;
  };
  /** Optional external EventBridge bus construct override; takes precedence over eventBusName. */
  readonly eventBus?: events.IEventBus;
  /** Optional existing EventBridge bus name override. Creates a dedicated bus when omitted or blank. */
  readonly eventBusName?: string;
  /** Optional EventBridge Source override. Defaults to "pay2get.orders" when omitted or blank. */
  readonly eventSource?: string;
  /** Opt-in to include buyer payerEmail in OrderCompleted event Detail payloads. Defaults to false. */
  readonly includePayerEmailInEvents?: boolean;
}

export class PayToDownload extends Construct {
  public readonly offersTable: ddb.Table;
  public readonly ordersTable: ddb.Table;
  public readonly contentBucket: s3.Bucket;
  public readonly siteBucket?: s3.Bucket;
  public readonly distribution?: cloudfront.Distribution;
  public readonly paypalSecret: secretsmanager.ISecret;
  public readonly userPool: cognito.UserPool;
  public readonly userPoolDomain: cognito.UserPoolDomain;
  public readonly userPoolClient: cognito.UserPoolClient;
  public readonly httpApi: apigw.HttpApi;
  public readonly publicApiBaseUrl: string;
  public readonly siteUrl?: string;
  public readonly adminUrl?: string;
  public readonly eventBus: events.IEventBus;
  public readonly orderEventsDlq: sqs.Queue;

  constructor(scope: Construct, id: string, props: PayToDownloadProps = {}) {
    super(scope, id);

    const stage = props.stage ?? "dev";
    const removalPolicy = props.removalPolicy ?? cdk.RemovalPolicy.DESTROY;
    const autoDeleteObjects = removalPolicy === cdk.RemovalPolicy.DESTROY;
    const deployFrontend = props.deployFrontend !== false;
    const maxDownloads = props.maxDownloads ?? 5;
    const orderRetentionDays = props.orderRetentionDays ?? 30;
    const pendingOrderRetentionHours = props.pendingOrderRetentionHours ?? 24;
    const maxUploadBytes = props.maxUploadBytes ?? 100 * 1024 * 1024;
    const paypalApiBase = props.paypalApiBase ?? "https://api-m.sandbox.paypal.com";
    const throttle = props.throttle ?? { rateLimit: 20, burstLimit: 50 };
    const devCallbackUrls = props.devCallbackUrls ?? [];

    // ---------------------------------------------------------------------
    // Data layer — DynamoDB on-demand (PAY_PER_REQUEST): zero idle cost.
    // ---------------------------------------------------------------------
    this.offersTable = new ddb.Table(this, "OffersTable", {
      partitionKey: { name: "offerId", type: ddb.AttributeType.STRING },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST,
      removalPolicy,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    });

    this.ordersTable = new ddb.Table(this, "OrdersTable", {
      partitionKey: { name: "orderId", type: ddb.AttributeType.STRING },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST,
      removalPolicy,
      timeToLiveAttribute: "ttl",
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      stream: ddb.StreamViewType.NEW_AND_OLD_IMAGES,
    });

    // ---------------------------------------------------------------------
    // Frontend hosting (created before API/ContentBucket so its domain can
    // lock down CORS and Cognito redirect URIs from first deploy).
    // ---------------------------------------------------------------------
    if (deployFrontend) {
      this.siteBucket = new s3.Bucket(this, "SiteBucket", {
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        encryption: s3.BucketEncryption.S3_MANAGED,
        enforceSSL: true,
        removalPolicy,
        autoDeleteObjects,
      });

      const urlRewriteFn = new cloudfront.Function(this, "SiteUrlRewriteFn", {
        runtime: cloudfront.FunctionRuntime.JS_2_0,
        code: cloudfront.FunctionCode.fromInline(
          [
            "function handler(event) {",
            "  var request = event.request;",
            "  var uri = request.uri;",
            '  if (uri === "/admin") {',
            "    return {",
            "      statusCode: 301,",
            '      statusDescription: "Moved Permanently",',
            '      headers: { location: { value: "/admin/" } }',
            "    };",
            "  }",
            '  if (uri.endsWith("/")) {',
            '    request.uri += "index.html";',
            "  }",
            "  return request;",
            "}",
          ].join("\n")
        ),
      });

      this.distribution = new cloudfront.Distribution(this, "SiteDistribution", {
        defaultRootObject: "index.html",
        ...(props.customDomain
          ? {
              domainNames: [props.customDomain.domainName],
              certificate: props.customDomain.certificate,
            }
          : {}),
        defaultBehavior: {
          origin: origins.S3BucketOrigin.withOriginAccessControl(this.siteBucket),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
          responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
          functionAssociations: [
            {
              function: urlRewriteFn,
              eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
            },
          ],
        },
        priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      });

      this.siteUrl = props.customDomain
        ? `https://${props.customDomain.domainName}`
        : `https://${this.distribution.distributionDomainName}`;
      this.adminUrl = `${this.siteUrl}/admin/`;
    }

    const devOrigins: string[] = [];
    for (const cbUrl of devCallbackUrls) {
      try {
        devOrigins.push(new URL(cbUrl).origin);
      } catch {
        // Ignore invalid dev callback URLs when deriving origins
      }
    }

    const resolvedContentOrigins = Array.from(
      new Set([
        ...(this.siteUrl ? [this.siteUrl] : []),
        ...(props.allowedOrigins ?? []),
        ...devOrigins,
      ])
    );
    const contentBucketCorsOrigins =
      resolvedContentOrigins.length > 0 ? resolvedContentOrigins : ["*"];

    // HttpApi never needs CloudFront's generated domain in CORS because the CloudFront
    // distribution proxies /api/* on the same origin; omitting it avoids a CloudFormation
    // circular dependency between SiteDistribution and HttpApi.
    const apiCorsOrigins = Array.from(
      new Set([
        ...(props.customDomain ? [`https://${props.customDomain.domainName}`] : []),
        ...(props.allowedOrigins ?? []),
        ...devOrigins,
      ])
    );

    // ---------------------------------------------------------------------
    // Private Content Bucket — presigned PUT/GET only.
    // ---------------------------------------------------------------------
    this.contentBucket = new s3.Bucket(this, "ContentBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      cors: [
        {
          allowedMethods: [s3.HttpMethods.PUT],
          allowedOrigins: contentBucketCorsOrigins,
          allowedHeaders: ["*"],
        },
      ],
      removalPolicy,
      autoDeleteObjects,
    });

    // ---------------------------------------------------------------------
    // Secrets — PayPal REST API credentials. Using generateSecretString
    // avoids overwriting populated credentials on subsequent cdk deploys.
    // ---------------------------------------------------------------------
    if (props.paypalSecret) {
      this.paypalSecret = props.paypalSecret;
    } else if (props.paypalSecretArn) {
      this.paypalSecret = secretsmanager.Secret.fromSecretCompleteArn(
        this,
        "PayPalSecret",
        props.paypalSecretArn
      );
    } else {
      this.paypalSecret = new secretsmanager.Secret(this, "PayPalSecret", {
        description: `PayPal REST API client credentials for pay-to-download (${stage})`,
        removalPolicy,
        generateSecretString: {
          secretStringTemplate: JSON.stringify({
            clientId: "CHANGE_ME",
            apiBase: paypalApiBase,
          }),
          generateStringKey: "clientSecret",
          excludePunctuation: true,
          passwordLength: 32,
        },
      });
    }

    // ---------------------------------------------------------------------
    // Auth — Cognito User Pool for admin routes.
    // ---------------------------------------------------------------------
    this.userPool = new cognito.UserPool(this, "AdminUserPool", {
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy,
    });

    const stack = cdk.Stack.of(this);
    const stackUuidPrefix = cdk.Fn.select(
      0,
      cdk.Fn.split("-", cdk.Fn.select(2, cdk.Fn.split("/", stack.stackId)))
    );
    const domainPrefix = props.cognitoDomainPrefix ?? `pay2dl-${stackUuidPrefix}`;

    this.userPoolDomain = this.userPool.addDomain("AdminUserPoolDomain", {
      cognitoDomain: { domainPrefix },
    });

    const callbackUrls = [...(this.adminUrl ? [this.adminUrl] : []), ...devCallbackUrls];

    this.userPoolClient = this.userPool.addClient("AdminSpaClient", {
      generateSecret: false,
      authFlows: { userSrp: true },
      ...(callbackUrls.length > 0
        ? {
            oAuth: {
              flows: { authorizationCodeGrant: true },
              scopes: [
                cognito.OAuthScope.OPENID,
                cognito.OAuthScope.EMAIL,
                cognito.OAuthScope.PROFILE,
              ],
              callbackUrls,
              logoutUrls: callbackUrls,
            },
          }
        : {}),
      preventUserExistenceErrors: true,
    });

    // ---------------------------------------------------------------------
    // Lambdas
    // ---------------------------------------------------------------------
    const nodeJsFnDefaults: Partial<lambdaNode.NodejsFunctionProps> = {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: cdk.Duration.seconds(15),
      bundling: { minify: true, sourceMap: true, target: "node22" },
    };

    const baseEnv = {
      NODE_OPTIONS: "--enable-source-maps",
    };

    const logGroupFor = (fnId: string) =>
      new logs.LogGroup(this, `${fnId}Logs`, {
        retention: logs.RetentionDays.TWO_WEEKS,
        removalPolicy,
      });

    const publicConfigFn = new lambdaNode.NodejsFunction(this, "PublicConfigFn", {
      ...nodeJsFnDefaults,
      entry: path.join(LAMBDA_DIR, "public-config", "index.ts"),
      environment: {
        ...baseEnv,
        PAYPAL_SECRET_ARN: this.paypalSecret.secretArn,
        MAX_DOWNLOADS: String(maxDownloads),
        ...(props.paypalClientId ? { PAYPAL_CLIENT_ID: props.paypalClientId } : {}),
      },
      logGroup: logGroupFor("PublicConfigFn"),
    });
    this.paypalSecret.grantRead(publicConfigFn);

    const offersListFn = new lambdaNode.NodejsFunction(this, "OffersListFn", {
      ...nodeJsFnDefaults,
      entry: path.join(LAMBDA_DIR, "offers-list", "index.ts"),
      environment: {
        ...baseEnv,
        OFFERS_TABLE: this.offersTable.tableName,
      },
      logGroup: logGroupFor("OffersListFn"),
    });
    this.offersTable.grantReadData(offersListFn);

    const createOrderFn = new lambdaNode.NodejsFunction(this, "PayPalCreateOrderFn", {
      ...nodeJsFnDefaults,
      entry: path.join(LAMBDA_DIR, "paypal-create-order", "index.ts"),
      environment: {
        ...baseEnv,
        OFFERS_TABLE: this.offersTable.tableName,
        ORDERS_TABLE: this.ordersTable.tableName,
        PAYPAL_SECRET_ARN: this.paypalSecret.secretArn,
        PENDING_ORDER_RETENTION_HOURS: String(pendingOrderRetentionHours),
      },
      logGroup: logGroupFor("PayPalCreateOrderFn"),
    });
    this.offersTable.grantReadData(createOrderFn);
    this.ordersTable.grantWriteData(createOrderFn);
    this.paypalSecret.grantRead(createOrderFn);

    const captureOrderFn = new lambdaNode.NodejsFunction(this, "PayPalCaptureOrderFn", {
      ...nodeJsFnDefaults,
      entry: path.join(LAMBDA_DIR, "paypal-capture-order", "index.ts"),
      environment: {
        ...baseEnv,
        OFFERS_TABLE: this.offersTable.tableName,
        ORDERS_TABLE: this.ordersTable.tableName,
        PAYPAL_SECRET_ARN: this.paypalSecret.secretArn,
        ORDER_RETENTION_DAYS: String(orderRetentionDays),
      },
      logGroup: logGroupFor("PayPalCaptureOrderFn"),
    });
    this.offersTable.grantReadData(captureOrderFn);
    this.ordersTable.grantReadWriteData(captureOrderFn);
    this.paypalSecret.grantRead(captureOrderFn);

    const downloadFn = new lambdaNode.NodejsFunction(this, "DownloadFn", {
      ...nodeJsFnDefaults,
      entry: path.join(LAMBDA_DIR, "download", "index.ts"),
      environment: {
        ...baseEnv,
        OFFERS_TABLE: this.offersTable.tableName,
        ORDERS_TABLE: this.ordersTable.tableName,
        CONTENT_BUCKET: this.contentBucket.bucketName,
        MAX_DOWNLOADS: String(maxDownloads),
      },
      logGroup: logGroupFor("DownloadFn"),
    });
    this.offersTable.grantReadData(downloadFn);
    this.ordersTable.grantReadWriteData(downloadFn);
    this.contentBucket.grantRead(downloadFn);

    const adminOffersFn = new lambdaNode.NodejsFunction(this, "AdminOffersFn", {
      ...nodeJsFnDefaults,
      entry: path.join(LAMBDA_DIR, "admin-offers", "index.ts"),
      environment: {
        ...baseEnv,
        OFFERS_TABLE: this.offersTable.tableName,
      },
      logGroup: logGroupFor("AdminOffersFn"),
    });
    this.offersTable.grantReadWriteData(adminOffersFn);

    const adminUploadUrlFn = new lambdaNode.NodejsFunction(this, "AdminUploadUrlFn", {
      ...nodeJsFnDefaults,
      entry: path.join(LAMBDA_DIR, "admin-upload-url", "index.ts"),
      environment: {
        ...baseEnv,
        CONTENT_BUCKET: this.contentBucket.bucketName,
        MAX_UPLOAD_BYTES: String(maxUploadBytes),
      },
      logGroup: logGroupFor("AdminUploadUrlFn"),
    });
    this.contentBucket.grantPut(adminUploadUrlFn);

    // ---------------------------------------------------------------------
    // Order events outbox — EventBridge bus + DynamoDB Streams publisher
    // ---------------------------------------------------------------------
    const trimmedEventBusName = props.eventBusName?.trim();
    if (props.eventBus) {
      this.eventBus = props.eventBus;
    } else if (trimmedEventBusName) {
      this.eventBus = events.EventBus.fromEventBusName(
        this,
        "OrderEventsBus",
        trimmedEventBusName
      );
    } else {
      this.eventBus = new events.EventBus(this, "OrderEventsBus");
    }

    this.orderEventsDlq = new sqs.Queue(this, "OrderEventsDlq", {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: cdk.Duration.days(14),
      removalPolicy,
    });

    const eventSource = props.eventSource?.trim() || "pay2get.orders";
    const includePayerEmailInEvents = props.includePayerEmailInEvents === true;

    const orderEventsPublisherFn = new lambdaNode.NodejsFunction(this, "OrderEventsPublisherFn", {
      ...nodeJsFnDefaults,
      entry: path.join(LAMBDA_DIR, "order-events-publisher", "index.ts"),
      environment: {
        ...baseEnv,
        EVENT_BUS_NAME: this.eventBus.eventBusName,
        STAGE: stage,
        EVENT_SOURCE: eventSource,
        INCLUDE_PAYER_EMAIL_IN_EVENTS: String(includePayerEmailInEvents),
      },
      logGroup: logGroupFor("OrderEventsPublisherFn"),
    });
    this.eventBus.grantPutEventsTo(orderEventsPublisherFn);

    orderEventsPublisherFn.addEventSource(
      new lambdaEventSources.DynamoEventSource(this.ordersTable, {
        startingPosition: lambda.StartingPosition.TRIM_HORIZON,
        batchSize: 100,
        bisectBatchOnError: true,
        retryAttempts: 5,
        reportBatchItemFailures: true,
        onFailure: new lambdaEventSources.SqsDlq(this.orderEventsDlq),
        filters: [
          lambda.FilterCriteria.filter({
            eventName: lambda.FilterRule.isEqual("MODIFY"),
            dynamodb: {
              OldImage: { status: { S: lambda.FilterRule.isEqual("CREATED") } },
              NewImage: { status: { S: lambda.FilterRule.isEqual("COMPLETED") } },
            },
          }),
        ],
      })
    );

    // ---------------------------------------------------------------------
    // HTTP API — canonical /api/* routes + stage throttling
    // ---------------------------------------------------------------------
    const corsPreflight =
      apiCorsOrigins.length > 0
        ? {
            allowOrigins: apiCorsOrigins,
            allowMethods: [apigw.CorsHttpMethod.ANY],
            allowHeaders: ["Content-Type", "Authorization"],
          }
        : !deployFrontend
          ? {
              allowOrigins: ["*"],
              allowMethods: [apigw.CorsHttpMethod.ANY],
              allowHeaders: ["Content-Type", "Authorization"],
            }
          : undefined;

    this.httpApi = new apigw.HttpApi(this, "HttpApi", {
      description: `Pay-to-download public + admin API (${stage})`,
      ...(corsPreflight ? { corsPreflight } : {}),
    });

    const defaultStage = this.httpApi.defaultStage?.node.defaultChild as apigw.CfnStage | undefined;
    if (defaultStage) {
      defaultStage.defaultRouteSettings = {
        throttlingRateLimit: throttle.rateLimit,
        throttlingBurstLimit: throttle.burstLimit,
      };
    }

    this.publicApiBaseUrl = this.siteUrl ? `${this.siteUrl}/api` : `${this.httpApi.apiEndpoint}/api`;
    captureOrderFn.addEnvironment("PUBLIC_API_BASE_URL", this.publicApiBaseUrl);

    this.httpApi.addRoutes({
      path: "/api/config",
      methods: [apigw.HttpMethod.GET],
      integration: new apigwIntegrations.HttpLambdaIntegration(
        "PublicConfigIntegration",
        publicConfigFn
      ),
    });
    this.httpApi.addRoutes({
      path: "/api/offers",
      methods: [apigw.HttpMethod.GET],
      integration: new apigwIntegrations.HttpLambdaIntegration(
        "OffersListIntegration",
        offersListFn
      ),
    });
    this.httpApi.addRoutes({
      path: "/api/paypal/orders",
      methods: [apigw.HttpMethod.POST],
      integration: new apigwIntegrations.HttpLambdaIntegration(
        "CreateOrderIntegration",
        createOrderFn
      ),
    });
    this.httpApi.addRoutes({
      path: "/api/paypal/orders/capture",
      methods: [apigw.HttpMethod.POST],
      integration: new apigwIntegrations.HttpLambdaIntegration(
        "CaptureOrderIntegration",
        captureOrderFn
      ),
    });
    this.httpApi.addRoutes({
      path: "/api/download/{orderId}",
      methods: [apigw.HttpMethod.GET],
      integration: new apigwIntegrations.HttpLambdaIntegration(
        "DownloadIntegration",
        downloadFn
      ),
    });

    const cognitoAuthorizer = new apigwAuthorizers.HttpUserPoolAuthorizer(
      "AdminAuthorizer",
      this.userPool,
      { userPoolClients: [this.userPoolClient] }
    );

    this.httpApi.addRoutes({
      path: "/api/admin/offers",
      methods: [apigw.HttpMethod.GET, apigw.HttpMethod.POST],
      integration: new apigwIntegrations.HttpLambdaIntegration(
        "AdminOffersIntegration",
        adminOffersFn
      ),
      authorizer: cognitoAuthorizer,
    });
    this.httpApi.addRoutes({
      path: "/api/admin/offers/{offerId}",
      methods: [apigw.HttpMethod.GET, apigw.HttpMethod.PUT, apigw.HttpMethod.DELETE],
      integration: new apigwIntegrations.HttpLambdaIntegration(
        "AdminOfferIntegration",
        adminOffersFn
      ),
      authorizer: cognitoAuthorizer,
    });
    this.httpApi.addRoutes({
      path: "/api/admin/uploads",
      methods: [apigw.HttpMethod.POST],
      integration: new apigwIntegrations.HttpLambdaIntegration(
        "AdminUploadUrlIntegration",
        adminUploadUrlFn
      ),
      authorizer: cognitoAuthorizer,
    });

    // ---------------------------------------------------------------------
    // CloudFront /api/* origin + static frontend deployment
    // ---------------------------------------------------------------------
    if (deployFrontend && this.distribution && this.siteBucket) {
      const apiOrigin = new origins.HttpOrigin(
        `${this.httpApi.httpApiId}.execute-api.${stack.region}.${stack.urlSuffix}`,
        {
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
        }
      );

      this.distribution.addBehavior("api/*", apiOrigin, {
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      });

      new s3deploy.BucketDeployment(this, "DeploySite", {
        sources: [
          s3deploy.Source.asset(props.frontendPath ?? DEFAULT_FRONTEND_DIR, {
            exclude: ["admin/config.local.js", "config.local.js"],
          }),
          s3deploy.Source.data(
            "config.js",
            ["window.APP_CONFIG = {", `  apiBaseUrl: "/api",`, "};"].join("\n")
          ),
          s3deploy.Source.data(
            "admin/config.js",
            [
              "window.APP_CONFIG = {",
              `  apiBaseUrl: "/api",`,
              `  cognitoDomain: "${this.userPoolDomain.baseUrl()}",`,
              `  cognitoClientId: "${this.userPoolClient.userPoolClientId}",`,
              `  cognitoRedirectUri: "${this.adminUrl}",`,
              "};",
            ].join("\n")
          ),
        ],
        destinationBucket: this.siteBucket,
        distribution: this.distribution,
        distributionPaths: ["/*"],
      });
    }
  }
}
