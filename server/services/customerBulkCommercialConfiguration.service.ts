import { and, eq, inArray } from "drizzle-orm";
import { auditLogs, customers } from "@shared/schema";
import { type BulkCustomerCommercialConfigurationInput } from "@shared/customerCommercialConfiguration";
import { db } from "../db";

export class CustomerBulkCommercialConfigurationError extends Error {
  constructor(public readonly statusCode: number, public readonly code: string, message: string) {
    super(message);
    this.name = "CustomerBulkCommercialConfigurationError";
  }
}

type CommercialUpdate = {
  organizationId: string;
  actorUserId: string;
  update: BulkCustomerCommercialConfigurationInput;
};

export async function updateCustomersCommercialConfiguration(input: CommercialUpdate) {
  return db.transaction(tx => updateCustomersCommercialConfigurationInTransaction(tx, input));
}

export async function updateCustomersCommercialConfigurationInTransaction(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], input: CommercialUpdate) {
  const customerIds = input.update.customerIds;
  if (!customerIds.length) {
    throw new CustomerBulkCommercialConfigurationError(400, "CUSTOMER_SELECTION_REQUIRED", "Select at least one customer.");
  }

    const selectedCustomers = await tx
      .select({
        id: customers.id,
        companyName: customers.companyName,
        paymentTerms: customers.paymentTerms,
        creditLimit: customers.creditLimit,
        creditLimitConfiguredAt: customers.creditLimitConfiguredAt,
        isTaxExempt: customers.isTaxExempt,
      })
      .from(customers)
      .where(and(eq(customers.organizationId, input.organizationId), inArray(customers.id, customerIds))).orderBy(customers.id).for('update');

    if (selectedCustomers.length !== customerIds.length) {
      throw new CustomerBulkCommercialConfigurationError(404, "CUSTOMER_NOT_FOUND", "One or more selected customers are unavailable in this organization.");
    }

    const now = new Date();
    if (input.update.operation === "set_payment_terms") {
      const paymentTerms = input.update.paymentTerms;
      const newValues = { paymentTerms: input.update.paymentTerms, bulk: true };
      await tx
        .update(customers)
        .set({ paymentTerms, updatedAt: now })
        .where(and(eq(customers.organizationId, input.organizationId), inArray(customers.id, customerIds)));
      await tx.insert(auditLogs).values(selectedCustomers.map((customer) => ({
        organizationId: input.organizationId,
        userId: input.actorUserId,
        actionType: "customer_updated",
        entityType: "customer",
        entityId: customer.id,
        entityName: customer.companyName,
        description: "Updated customer payment terms in a bulk customer action.",
        oldValues: { paymentTerms: customer.paymentTerms },
        newValues,
      })));
      return { updatedCount: selectedCustomers.length, customerIds, operation: input.update.operation, paymentTerms };
    }

    if (input.update.operation === "set_tax_status") {
      const isTaxExempt = input.update.isTaxExempt;
      const newValues = { isTaxExempt: input.update.isTaxExempt, bulk: true };
      await tx
        .update(customers)
        .set({ isTaxExempt, updatedAt: now })
        .where(and(eq(customers.organizationId, input.organizationId), inArray(customers.id, customerIds)));
      await tx.insert(auditLogs).values(selectedCustomers.map((customer) => ({
        organizationId: input.organizationId,
        userId: input.actorUserId,
        actionType: "customer_tax_status_updated",
        entityType: "customer",
        entityId: customer.id,
        entityName: customer.companyName,
        description: "Updated customer tax status in a bulk customer action.",
        oldValues: { isTaxExempt: customer.isTaxExempt },
        newValues,
      })));
      return { updatedCount: selectedCustomers.length, customerIds, operation: input.update.operation, isTaxExempt };
    }

    const creditLimit = input.update.creditLimit;
    const configuredAt = creditLimit === null ? null : now;
    const persistedCreditLimit = creditLimit === null ? "0.00" : creditLimit.toFixed(2);
    await tx
      .update(customers)
      .set({ creditLimit: persistedCreditLimit, creditLimitConfiguredAt: configuredAt, updatedAt: now })
      .where(and(eq(customers.organizationId, input.organizationId), inArray(customers.id, customerIds)));
    await tx.insert(auditLogs).values(selectedCustomers.map((customer) => ({
      organizationId: input.organizationId,
      userId: input.actorUserId,
      actionType: "customer_credit_limit_updated",
      entityType: "customer",
      entityId: customer.id,
      entityName: customer.companyName,
      description: creditLimit === null ? "Cleared customer credit limit in a bulk customer action." : "Updated customer credit limit in a bulk customer action.",
      oldValues: { creditLimit: customer.creditLimit, creditLimitConfiguredAt: customer.creditLimitConfiguredAt },
      newValues: { creditLimit: persistedCreditLimit, creditLimitConfiguredAt: configuredAt, bulk: true },
    })));
    return { updatedCount: selectedCustomers.length, customerIds, operation: input.update.operation, creditLimit: creditLimit === null ? null : persistedCreditLimit };
}
