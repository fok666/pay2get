export interface CreatePaymentOrderInput {
  offerId: string;
  description: string;
  amountValue: string;
  currency: string;
  idempotencyKey?: string;
}

export interface CreatedPaymentOrder {
  orderId: string;
  status: string;
}

export interface CapturedPaymentOrder {
  orderId: string;
  status: string;
  captureStatus?: string;
  amountValue?: string;
  amountCurrency?: string;
  payerEmail?: string;
  offerId?: string;
}

export interface PublicPaymentConfig {
  provider: string;
  configured: boolean;
  paypalClientId: string | null;
}

export interface PaymentProvider {
  readonly name: string;
  getPublicConfig(): Promise<PublicPaymentConfig>;
  createOrder(input: CreatePaymentOrderInput): Promise<CreatedPaymentOrder>;
  captureOrder(orderId: string): Promise<CapturedPaymentOrder>;
}
