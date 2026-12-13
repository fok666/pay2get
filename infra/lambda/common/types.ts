export interface Offer {
  offerId: string;
  title: string;
  description: string;
  priceValue: string; // decimal string, e.g. "9.99" — PayPal requires string amounts
  priceCurrency: string; // e.g. "USD"
  s3Key: string; // private content-bucket key, never exposed to public listing
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export type PublicOffer = Omit<Offer, "s3Key" | "active">;

export function toPublicOffer(offer: Offer): PublicOffer {
  const { s3Key, active, ...rest } = offer;
  return rest;
}

export interface OrderRecord {
  orderId: string;
  offerId: string;
  offerTitle?: string;
  s3Key?: string;
  status: "CREATED" | "COMPLETED";
  amountValue: string;
  amountCurrency: string;
  payerEmail?: string;
  createdAt: string;
  completedAt?: string;
  downloadCount: number;
  ttl: number; // epoch seconds, DynamoDB TTL attribute for automatic cleanup
}
