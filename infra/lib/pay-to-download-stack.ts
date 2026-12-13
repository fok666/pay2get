import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import { PayToDownload, type PayToDownloadProps } from "./pay-to-download-construct";

export interface PayToDownloadStackProps extends cdk.StackProps, PayToDownloadProps {}

export class PayToDownloadStack extends cdk.Stack {
  public readonly app: PayToDownload;

  constructor(scope: Construct, id: string, props: PayToDownloadStackProps = {}) {
    super(scope, id, props);

    this.app = new PayToDownload(this, "App", props);

    if (this.app.siteUrl) {
      new cdk.CfnOutput(this, "SiteUrl", { value: this.app.siteUrl });
    }
    if (this.app.adminUrl) {
      new cdk.CfnOutput(this, "AdminUrl", { value: this.app.adminUrl });
    }
    new cdk.CfnOutput(this, "ApiBaseUrl", { value: this.app.publicApiBaseUrl });
    new cdk.CfnOutput(this, "DirectApiEndpoint", { value: this.app.httpApi.apiEndpoint });
    new cdk.CfnOutput(this, "PayPalSecretArn", { value: this.app.paypalSecret.secretArn });
    new cdk.CfnOutput(this, "OffersTableName", { value: this.app.offersTable.tableName });
    new cdk.CfnOutput(this, "OrdersTableName", { value: this.app.ordersTable.tableName });
    new cdk.CfnOutput(this, "ContentBucketName", { value: this.app.contentBucket.bucketName });
    new cdk.CfnOutput(this, "CognitoUserPoolId", { value: this.app.userPool.userPoolId });
    new cdk.CfnOutput(this, "CognitoClientId", { value: this.app.userPoolClient.userPoolClientId });
    new cdk.CfnOutput(this, "CognitoDomain", { value: this.app.userPoolDomain.baseUrl() });
    new cdk.CfnOutput(this, "EventBusName", { value: this.app.eventBus.eventBusName });
    new cdk.CfnOutput(this, "EventBusArn", { value: this.app.eventBus.eventBusArn });
    new cdk.CfnOutput(this, "OrderEventsDlqUrl", { value: this.app.orderEventsDlq.queueUrl });
  }
}
