import { afterAll, beforeAll, describe, expect, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import {eq} from 'drizzle-orm';
import express from "express";
import request from "supertest";
import { db, pool } from "../db";
import { customers, customerContacts, orders, organizations, quotes, users } from "@shared/schema";
import { QuotesRepository } from "../storage/quotes.repo";
import { registerQuoteRoutes } from "../routes/quotes.routes";
import { staffOperationsFor } from "../operations";
import { createCleanCapabilityGateway } from "../services/assistant/cleanCapabilityGateway";
import type { AssistantOperatorTrustedContext } from "../services/assistant/operatorRuntime";

const org = `quote-search-${randomUUID()}`;
const otherOrg = `quote-search-other-${randomUUID()}`;
const actor = randomUUID();
const otherActor = randomUUID();
const customerId = randomUUID();
const contactId = randomUUID();
const targetId = randomUUID();
const repo = new QuotesRepository(db);

function application(organizationId = org, role = "owner", userId = actor) {
    const app = express();
    app.use(express.json());
    const context: express.RequestHandler = (req, _res, next) => {
        Object.assign(req, { organizationId, user: { id: userId }, actorOrgRole: role });
        next();
    };
    registerQuoteRoutes(app, { isAuthenticated: context, tenantContext: context, isAdmin: context });
    return app;
}
const app = application();
const nativeOperations = staffOperationsFor(app);
const registryActor = (role: string) => ({ organizationId: org, userId: actor, organizationRole: role, permissions: [] });
const gateway = createCleanCapabilityGateway({ vision: false, staffOperations:nativeOperations });
function dispatch(role: string, args: Record<string, unknown>, permissions = ['assistant.internal_staff'], organizationId = org) {
    const context = { scope: { organizationId, userId: actor }, actor: { userId: actor, organizationRole: role, email: null }, permissions,
        correlationId: randomUUID(), conversationId: 'quotes-test', goal: 'search', context: { route: '/quotes' } } as AssistantOperatorTrustedContext;
    return gateway.execute({ toolName: 'application.dispatch', arguments: { operation: 'quotes.list', arguments: {view:'summary',...args} }, context });
}
async function list(search: string, extra: Record<string, string | number> = {}, instance = app) {
    const response = await request(instance).get("/api/quotes").query({
        search, source: "internal", page: 1, pageSize: 25, sortBy: "date", sortDir: "desc", ...extra,
    });
    expect(response.status).toBe(200);
    return response.body;
}

beforeAll(async () => {
    await db.insert(organizations).values([
        { id: org, name: "Quote search isolated QA", slug: org },
        { id: otherOrg, name: "Other search tenant", slug: otherOrg },
    ]);
    await db.insert(users).values([
        { id: actor, email: `${actor}@example.invalid` },
        { id: otherActor, email: `${otherActor}@example.invalid` },
    ]);
    await db.insert(customers).values({ id: customerId, organizationId: org, companyName: "Office Hub" });
    await db.insert(customerContacts).values({ id: contactId, organizationId: org, customerId, firstName: "Alex", lastName: "Search", email: "quotes@example.invalid" });
    await db.insert(quotes).values([
        { id: targetId, organizationId: org, userId: actor, customerId, contactId, quoteNumber: 20900,
            label: "24×36 Foam", status: "draft", createdAt: new Date("2026-01-01T12:00:00Z") },
        ...Array.from({ length: 30 }, (_, index) => ({ organizationId: org, userId: actor,
            quoteNumber: 21000 + index, label: "Page filler", status: "active" as const,
            createdAt: new Date(`2026-02-${String(index % 28 + 1).padStart(2, "0")}T12:00:00Z`) })),
        { organizationId: otherOrg, userId: actor, quoteNumber: 20900, label: "Other tenant" },
        { organizationId: org, userId: otherActor, quoteNumber: 20901, displayNumber: "QT-20901", numberCore: 20901, label: "Other author" },
        { organizationId: org, userId: actor, quoteNumber: 20902, numberCore: 30902, label: "Literal 50%_discount" },
        { organizationId: org, userId: actor, quoteNumber: 20903, status: 'pending_approval' },
        { organizationId: org, userId: otherActor, quoteNumber: 20904, status: 'pending_approval' },
        { organizationId: org, userId: actor, quoteNumber: 20905, source: 'customer_quick_quote' },
        { organizationId: org, userId: otherActor, quoteNumber: 20906, source: 'customer_quick_quote' },
    ]);
    // Quotes have no independent PO field. Search their canonical linked Order PO when present.
    await db.insert(orders).values({ organizationId: org, orderNumber: "QA-PO", quoteId: targetId,
        customerId, poNumber: "OH-REFERENCE-777", createdByUserId: actor });
});
afterAll(async () => { await pool.end(); });

describe("authorized Quote list search through route and real PostgreSQL", () => {
    test('admin history, creator detail, and authenticated downloads retain separate boundaries', async()=>{
        const [active]=await db.insert(quotes).values({organizationId:org,userId:otherActor,quoteNumber:30090,status:'active',customerName:'Admin export fixture'}).returning();
        try {
            const member=registryActor('member'),admin=registryActor('admin');
            const fetch=(id:string,a=admin,i:Record<string,unknown>={})=>nativeOperations.read(id,a,i);
            const native=await request(app).get('/api/admin/quotes').query({searchCustomer:'Admin export fixture'}).expect(200);
            expect(native.body.map((r:any)=>r.id)).toEqual([active.id]);
            expect(Object.keys(native.body[0].user).sort()).toEqual(['email','firstName','id','lastName']);
            expect(JSON.parse(JSON.stringify(await fetch('quotes.admin_list',admin,{searchCustomer:'Admin export fixture'})))).toEqual(native.body);
            await expect(fetch('quotes.admin_list',member)).rejects.toMatchObject({status:404});
            await expect(fetch('quotes.admin_export',member)).rejects.toMatchObject({status:404});
            const adminCsv=await fetch('quotes.admin_export') as {authenticatedUrl:string};
            expect((await request(app).get(adminCsv.authenticatedUrl)).text).toContain('Selected Options,Options Cost');
            await expect(fetch('quotes.detail',member,{quoteId:active.id})).rejects.toMatchObject({status:404});
            await request(application(org,'member')).get(`/api/quotes/${active.id}`).expect(404);
            const detail=await request(application(org,'employee')).get(`/api/quotes/${active.id}`).expect(200);
            expect(Object.keys(detail.body.user).sort()).toEqual(['email','firstName','id','lastName']);
            await expect(fetch('quotes.pdf',member,{quoteId:active.id})).rejects.toMatchObject({status:404});
            expect(await fetch('quotes.pdf',admin,{quoteId:active.id,disposition:'download'})).toEqual({authenticatedUrl:`/api/quotes/${active.id}/pdf?disposition=download`});
            const csv=await fetch('quotes.export',member,{search:'Admin export fixture',columns:'quoteNumber'}) as {authenticatedUrl:string};
            expect((await request(application(org,'member')).get(csv.authenticatedUrl)).text).not.toContain('30090');
        }finally{await db.delete(quotes).where(eq(quotes.id,active.id));}
    });
    test.each(['member', 'admin'])('%s sees the same ordered rows and totals through native list and direct dispatch', async role => {
        for (const page of [1, 2]) {
            const native = await list('', { pageSize: 20, page }, application(org, role));
            const chat = await dispatch(role, { source: 'internal', pageSize: 20, page });
            expect(chat.status).toBe('succeeded');
            const data = chat.result!.data as { totalCount: number; items: { id: string;sourceLink:{href:string} }[] };
            expect(data.totalCount).toBe(role === 'member' ? 33 : 35);
            expect(data.totalCount).toBe(native.totalCount);
            expect(data.items.map(q => q.sourceLink.href)).toEqual(native.items.map((q: { id: string }) => `/quotes/${q.id}`));
            const summary=await list('',{source:'internal',view:'summary',pageSize:20,page},application(org,role));
            expect(JSON.parse(JSON.stringify(data))).toEqual(summary);
            expect(chat.result?.provenance?.sourceLinks.map(l=>l.href)).toEqual(data.items.slice(0,10).map(q=>q.sourceLink.href));
            const direct = await nativeOperations.read('quotes.list', registryActor(role), { source: 'internal', page, pageSize: 20 }) as typeof native;
            expect(direct.totalCount).toBe(native.totalCount);
            expect(direct.items.map((q: { id: string }) => q.id)).toEqual(data.items.map(q => q.id));
            expect(direct.items[0].user).not.toHaveProperty('passwordHash');
        }
        const filtered = await dispatch(role, { search: '20901' });
        expect(filtered.result?.data).toMatchObject({ totalCount: role === 'member' ? 0 : 1 });
        expect((await dispatch(role,{search:'20900',lifecycle:'closed'})).result?.data).toMatchObject({items:[{id:targetId,status:'converted',open:false}]});
        expect((await dispatch(role,{search:'20900',lifecycle:'open'})).result?.data).toMatchObject({items:[]});
    });
    test('source selection never removes creator scope; native draft and converted filters overlap', async () => {
        const employee = application(org, 'employee');
        const source = 'customer_quick_quote';
        const native = await list('', { source }, employee);
        expect(native.totalCount).toBe(1);
        expect((await dispatch('employee', { source })).result?.data).toMatchObject({ totalCount: 1, items: [{ id: native.items[0].id }] });
        expect((await dispatch('employee', { search: '20905' })).result?.data).toMatchObject({ totalCount: 0 });
        for (const status of ['draft', 'converted']) {
            const expected = 1;
            expect((await list('20900', { status }, employee)).totalCount).toBe(expected);
            expect((await dispatch('employee', { search: '20900', status })).result?.data).toMatchObject({ totalCount: expected });
        }
    });
    test('own pending rows remain listable without granting access to the approval queue or count', async () => {
        const memberApp = application(org, 'member');
        for (const [id, path] of [['quotes.pending_approvals','/api/quotes/pending-approvals'], ['quotes.pending_approvals_count','/api/quotes/pending-approvals/count']]) {
            expect((await request(memberApp).get(path)).status).toBe(403);
            await expect(nativeOperations.inspect(id, registryActor('member'))).rejects.toMatchObject({ status: 404 });
            await expect(nativeOperations.read(id, registryActor('member'), {})).rejects.toMatchObject({ status: 404 });
            const native = await request(app).get(path);
            expect(native.body).toMatchObject({ success: true, count: 2 });
            const direct = await nativeOperations.read(id, registryActor('admin'), {});
            expect(JSON.parse(JSON.stringify(direct))).toEqual(native.body);
        }
        const own = await list('', { status: 'pending_approval' }, memberApp);
        expect(own).toMatchObject({ totalCount: 1, items: [{ quoteNumber: 20903 }] });
        expect((await dispatch('member', { status: 'pending_approval' })).result?.data).toMatchObject({ totalCount: 1, items: [{ id: own.items[0].id }] });
        expect((await dispatch('admin', { status: 'pending_approval' })).result?.data).toMatchObject({ totalCount: 2 });
        await expect(nativeOperations.read('quotes.list', registryActor('member'), { userRole: 'admin' })).rejects.toMatchObject({ status: 400 });
        expect((await dispatch('member', { organizationRole: 'admin' })).status).not.toBe('succeeded');
        expect((await dispatch('admin', {}, [])).status).toBe('permission_denied');
    });
    test("reproduces the old customer-only failure and finds 20900 beyond the loaded page", async () => {
        const context={scope:{organizationId:org,userId:actor},actor:{userId:actor,organizationRole:'admin'},permissions:['assistant.internal_staff']} as AssistantOperatorTrustedContext;
        const ref=await gateway.execute({toolName:'application.dispatch',arguments:{operation:'quotes.detail',arguments:{quoteId:targetId,view:'summary'}},context});
        const detail=await request(application()).get(`/api/quotes/${targetId}?view=summary`).expect(200);
        expect(JSON.parse(JSON.stringify(ref.result?.data))).toEqual(detail.body);
        expect(ref.result?.provenance?.sourceLinks.map(l=>l.href)).toEqual([`/quotes/${targetId}`,`/customers/${customerId}`,expect.stringMatching(/^\/orders\//)]);
        expect((await dispatch('admin',{customerId})).result?.data).toMatchObject({totalCount:1,items:[{id:targetId}]});
        const old = await repo.getUserQuotesPaginated(org, actor, { userRole: "owner", searchCustomer: "20900", page: 1, pageSize: 25, includeThumbnails: false });
        expect(old.totalCount).toBe(0);
        const unfiltered = await list("");
        expect(unfiltered.items.some((row: { id: string }) => row.id === targetId)).toBe(false);
        const found = await list("20900");
        expect(found.totalCount).toBe(1);
        expect(found.items[0]).toMatchObject({ id: targetId, quoteNumber: 20900, customerName: "Office Hub", label: "24×36 Foam", status: "draft" });
    });
    test.each(["QT-20900", "qt-20900", " office HUB ", "24×36 Foam", "Foam", "OH-REFERENCE-777", "REFERENCE-77", "Alex Search"])("matches %s", async term => {
        expect((await list(term)).items.map((row: { id: string }) => row.id)).toEqual([targetId]);
    });
    test("matches modern display/core identities and treats wildcard input as literal text", async () => {
        expect((await list("QT-20901")).totalCount).toBe(1);
        expect((await list("30902")).totalCount).toBe(1);
        expect((await list("50%_")).totalCount).toBe(1);
        expect((await list("QT")).totalCount).toBe(1);
        expect((await list("missing-20999")).totalCount).toBe(0);
    });
    test("count, pagination and sorting use the same complete filtered dataset", async () => {
        const first = await list("Page filler", { pageSize: 10, sortBy: "quoteNumber", sortDir: "asc" });
        const second = await list("Page filler", { pageSize: 10, page: 2, sortBy: "quoteNumber", sortDir: "asc" });
        expect(first).toMatchObject({ totalCount: 30, totalPages: 3, hasNext: true, hasPrev: false });
        expect(first.items[0].quoteNumber).toBe(21000);
        expect(second.items[0].quoteNumber).toBe(21010);
        expect(second).toMatchObject({ page: 2, totalCount: 30, hasPrev: true });
    });
    test("status, dates, visibility, source and role restrictions remain effective", async () => {
        expect((await list("Foam", { status: "converted" })).totalCount).toBe(1);
        expect((await list("Foam", { status: "sent" })).totalCount).toBe(0);
        expect((await list("Foam", { startDate: "2026-02-01" })).totalCount).toBe(0);
        expect((await list("Foam", { endDate: "2026-01-02" })).totalCount).toBe(1);
        expect((await list("Foam", { portalVisibility: "visible" })).totalCount).toBe(0);
        expect((await list("Foam", { source: "customer_quick_quote" })).totalCount).toBe(0);
        expect((await list("20900", {}, application(org, "employee", otherActor))).totalCount).toBe(0);
        expect((await list("20900", {}, application(org, "employee"))).totalCount).toBe(1);
    });
    test("tenant scope includes linked customer/contact and PO matches", async () => {
        expect((await list("20900", {}, application(otherOrg))).items[0].label).toBe("Other tenant");
        expect((await list("Office Hub", {}, application(otherOrg))).totalCount).toBe(0);
        expect((await list("REFERENCE", {}, application(otherOrg))).totalCount).toBe(0);
        expect((await list("Alex Search", {}, application(otherOrg))).totalCount).toBe(0);
    });
    test("unpaginated API and all-matching export retain the search", async () => {
        const response = await request(app).get("/api/quotes").query({ search: "QT-20900", source: "internal" });
        expect(response.status).toBe(200);
        expect(response.body.map((row: { id: string }) => row.id)).toEqual([targetId]);
        const csv = await request(app).get("/api/quotes/export.csv").query({ search: "20900", source: "internal" });
        expect(csv.status).toBe(200);
        expect(csv.text).toContain("24×36 Foam");
        expect(csv.text).not.toContain("Page filler");
    });
    test('sent includes expired; approved and rejected include converted; unpaged retains its original filter behavior', async () => {
        const tenant = `status-${randomUUID()}`;
        await db.insert(organizations).values({ id: tenant, name: 'Status fixture', slug: tenant });
        const [customer] = await db.insert(customers).values({ organizationId: tenant, companyName: 'Status fixture' }).returning();
        const stored = await db.insert(quotes).values([
            { organizationId: tenant, userId: actor, quoteNumber: 30001, status: 'pending', validUntil: '2000-01-01' },
            { organizationId: tenant, userId: actor, quoteNumber: 30002, status: 'active' },
            { organizationId: tenant, userId: actor, quoteNumber: 30003, status: 'canceled' },
        ]).returning();
        await db.insert(orders).values(stored.slice(1).map(q => ({ organizationId: tenant, orderNumber: String(q.quoteNumber), quoteId: q.id, customerId: customer.id, createdByUserId: actor })));
        const http = application(tenant, 'member');
        for (const [status, expected] of Object.entries({ sent: [30001], expired: [30001], approved: [30002], rejected: [30003], converted: [30002, 30003] })) {
            const native = await list('', { status }, http);
            expect(native.items.map((q: { quoteNumber: number }) => q.quoteNumber).sort()).toEqual(expected);
            const chat = await dispatch('member', { status }, undefined, tenant);
            expect(chat.result?.data).toMatchObject({ totalCount: expected.length });
            expect((chat.result!.data as {items: {quoteNumber: string}[]}).items.map(q => Number(q.quoteNumber)).sort()).toEqual(expected);
        }
        const unpaged = await request(http).get('/api/quotes').query({ status: 'pending_approval' });
        expect(unpaged.status).toBe(200);
        expect(unpaged.body).toHaveLength(3);
    });
    test('workflow decisions preserve native role and rollback boundaries', async () => {
        const [quote] = await db.insert(quotes).values({ organizationId: org, userId: actor, quoteNumber: 32110, status: 'draft' }).returning();
        const input = { quoteId: quote.id };
        const admin = registryActor('admin');
        const current = () => nativeOperations.read('quotes.workflow', admin, input);
        const before = await nativeOperations.preview('quotes.approve', admin, input);
        expect(await current()).toMatchObject({ data: null });
        await expect(nativeOperations.preview('quotes.approve', registryActor('employee'), input)).rejects.toMatchObject({ status: 404 });
        await expect(nativeOperations.preview('quotes.approve', { ...admin, organizationId: otherOrg }, input)).rejects.toMatchObject({ status: 404 });
        expect((await request(application(org, 'member')).post(`/api/quotes/${quote.id}/approve`)).status).toBe(403);
        await expect(db.transaction(async tx => {
            await nativeOperations.execute('quotes.approve', admin, input, tx);
            throw new Error('rollback workflow');
        })).rejects.toThrow('rollback workflow');
        expect(await current()).toMatchObject({ data: null });
        const changes = await request(app).post(`/api/quotes/${quote.id}/request-changes`).send({ notes: 'check size' });
        expect(changes.body).toMatchObject({ data: { status: 'change_requested', staffNotes: 'check size' } });
        expect((await nativeOperations.preview('quotes.approve', admin, input)).revision).not.toBe(before.revision);
        expect((await request(app).post(`/api/quotes/${quote.id}/reject`).send({ reason: 'too small' })).body).toMatchObject({ data: { rejectedByUserId: actor, rejectionReason: 'too small' } });
        expect((await request(app).post(`/api/quotes/${quote.id}/approve`)).body).toMatchObject({ data: { status: 'staff_approved', approvedByStaffUserId: actor } });
    });
});
