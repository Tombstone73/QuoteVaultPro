/**
 * search.routes.ts
 *
 * Global search route extracted from server/routes.ts.
 *
 * Routes:
 *   GET /api/search
 *
 * Placement: server/routes/search.routes.ts
 * Registered by: server/routes.ts via registerSearchRoutes
 */

import type { Express } from "express";
import { eq, desc } from "drizzle-orm";
import { db } from "../db";
import { invoices } from "@shared/schema";
import { storage } from "../storage";
import { z } from 'zod';
import { defineStaffRead, staffActorFromRequest, StaffOperationError, staffOperationsFor } from '../operations';
import { sealedReadEvidence } from '../operations/readEvidence';
import type { StaffOperationActor } from '../operations';
import { registerInvestigationReads } from '../services/investigation/staffInvestigation';
import { documentNumberMatchesSearch, resolveDocumentDisplayNumber } from "@shared/documentNumbering";

export function registerSearchRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
  },
): void {
  const { isAuthenticated, tenantContext } = middleware;

  const operations = staffOperationsFor(app);
  const input = z.object({query:z.string().max(160)}).strict();
  async function read({organizationId}:StaffOperationActor, {query}:z.output<typeof input>) {
      if (!query || query.length < 2) {
        return { customers: [], contacts: [], orders: [], quotes: [], invoices: [], jobs: [] };
      }

      const lowerQuery = query.toLowerCase();

      // Search customers
      const customersResults = await storage.getAllCustomers(organizationId, { search: query });
      const customers = customersResults.slice(0, 5).map((customer: any) => ({
        id: customer.id,
        title: customer.companyName,
        subtitle: customer.email || customer.phone || undefined,
        url: `/customers/${customer.id}`,
      }));

      // Search contacts
      const contactsResults = await storage.getAllContacts(organizationId, { search: query, page: 1, pageSize: 5 });
      const contacts = contactsResults.slice(0, 5).map((contact: any) => ({
        id: contact.id,
        title: `${contact.firstName} ${contact.lastName}`,
        subtitle: contact.email || contact.companyName || undefined,
        url: `/contacts/${contact.id}`,
      }));

      // Search orders
      const allOrders = await storage.getAllOrders(organizationId);
      const matchingOrders = allOrders
        .filter((order: any) =>
          documentNumberMatchesSearch({
            query,
            displayNumber: order.displayNumber,
            numberCore: order.numberCore,
            legacyNumber: order.orderNumber,
          }) ||
          String(order.jobNumber || '').toLowerCase().includes(lowerQuery) ||
          String(order.customerPO || '').toLowerCase().includes(lowerQuery) ||
          String(order.customerName || '').toLowerCase().includes(lowerQuery)
        )
        .slice(0, 5)
        .map((order: any) => {
          const displayNumber = resolveDocumentDisplayNumber({
            displayNumber: order.displayNumber,
            numberCore: order.numberCore,
            legacyNumber: order.orderNumber,
          }) || order.id.slice(0, 8);
          return {
            id: order.id,
            title: `Order ${displayNumber}`,
            subtitle: [order.customerName, order.status, order.createdAt ? new Date(order.createdAt).toLocaleDateString() : null].filter(Boolean).join(" • ") || undefined,
            url: `/orders/${order.id}`,
          };
        });

      // Search quotes
      const allQuotes = await storage.getAllQuotes(organizationId);
      const matchingQuotes = allQuotes
        .filter((quote: any) =>
          documentNumberMatchesSearch({
            query,
            displayNumber: quote.displayNumber,
            numberCore: quote.numberCore,
            legacyNumber: quote.quoteNumber,
          }) ||
          String(quote.customerName || '').toLowerCase().includes(lowerQuery)
        )
        .slice(0, 5)
        .map((quote: any) => {
          const displayNumber = resolveDocumentDisplayNumber({
            displayNumber: quote.displayNumber,
            numberCore: quote.numberCore,
            legacyNumber: quote.quoteNumber,
          }) || quote.id.slice(0, 8);
          return {
            id: quote.id,
            title: `Quote ${displayNumber}`,
            subtitle: [quote.customerName, quote.status, quote.createdAt ? new Date(quote.createdAt).toLocaleDateString() : null].filter(Boolean).join(" • ") || undefined,
            url: `/edit-quote/${quote.id}`,
          };
        });

      // Search invoices
      const allInvoices = await db
        .select()
        .from(invoices)
        .where(eq(invoices.organizationId, organizationId))
        .orderBy(desc(invoices.createdAt));

      const matchingInvoices = allInvoices
        .filter((invoice: any) =>
          documentNumberMatchesSearch({
            query,
            displayNumber: invoice.displayNumber,
            numberCore: invoice.numberCore,
            legacyNumber: invoice.invoiceNumber,
          }) ||
          String(invoice.customerName || '').toLowerCase().includes(lowerQuery)
        )
        .slice(0, 5)
        .map((invoice: any) => {
          const displayNumber = resolveDocumentDisplayNumber({
            displayNumber: invoice.displayNumber,
            numberCore: invoice.numberCore,
            legacyNumber: invoice.invoiceNumber,
          }) || invoice.id.slice(0, 8);
          return {
            id: invoice.id,
            title: `Invoice ${displayNumber}`,
            subtitle: [invoice.customerName, invoice.status, invoice.issueDate ? new Date(invoice.issueDate).toLocaleDateString() : null].filter(Boolean).join(" • ") || undefined,
            url: `/invoices/${invoice.id}`,
          };
        });

      // Search jobs (from orders)
      const jobsFromOrders = allOrders
        .filter((order: any) =>
          order.jobNumber && String(order.jobNumber).toLowerCase().includes(lowerQuery)
        )
        .slice(0, 5)
        .map((order: any) => ({
          id: order.id,
          title: `Job ${order.jobNumber}`,
          subtitle: order.customerName || order.status || undefined,
          url: `/production/${order.id}`,
        }));

      return {
        customers,
        contacts,
        orders: matchingOrders,
        quotes: matchingQuotes,
        invoices: matchingInvoices,
        jobs: jobsFromOrders,
      };

  }
  operations.register(defineStaffRead({ id: 'search.global', description: 'Search the native header across customers, contacts, orders, quotes, invoices and order job numbers. Up to five links per group; a link is not detail access or membership in the ordinary list.',
    input, transports:[{method:'GET',path:'/api/search'}], available:()=>true, authorize:()=>{}, read,
    // Mixed results include linked labels and rank. Recheck the exact native projection.
    evidence:sealedReadEvidence('search.global',input,read),
  }));
  registerInvestigationReads(operations);
  app.get("/api/search", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      res.json(await operations.read('search.global', staffActorFromRequest(req), {query:req.query.q ?? ''}));
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({message:error.message});
      console.error("[GLOBAL SEARCH API] Error performing search:", error);
      res.status(500).json({ message: "Search failed" });
    }
  });
}
