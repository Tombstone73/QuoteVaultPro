import { and, eq, or, sql } from "drizzle-orm";
import { itemTagReceiptWidthMm } from "@shared/itemTagDirectPrint";
import { printerProfiles } from "@shared/schema";

export const travelerItemTagProfile = and(
  eq(printerProfiles.printerType, "production_ticket"),
  eq(printerProfiles.receiptWidthMm, String(itemTagReceiptWidthMm)),
  sql`${printerProfiles.supportedDocuments} ? 'traveler'`,
);
export const productionItemLabelProfile = sql`${printerProfiles.supportedDocuments} ? 'production_item_label'`;
export const itemTagPrinterProfile = or(travelerItemTagProfile, productionItemLabelProfile);
