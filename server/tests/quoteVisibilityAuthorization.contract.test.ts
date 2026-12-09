import { describe, expect, test } from "@jest/globals";
import fs from "node:fs";
import path from "node:path";
import {projectQuoteRow} from '../operations/quotes';

const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), "utf8");

describe("Quote visibility authorization contract", () => {
  test('quote projections allowlist user identity and remove nested private thumbnail links',()=>{
    const signed='https://private.example.invalid/opaque-ticket';
    const projected=projectQuoteRow({user:{id:'staff',email:'staff@example.invalid',passwordHash:'secret',refreshToken:'private'},previewThumbnails:[signed],lineItems:[{product:{imageUrl:signed}}]});
    expect(projected).toEqual({user:{id:'staff',email:'staff@example.invalid'},previewThumbnails:[],lineItems:[{product:{imageUrl:null}}]});
  });
  test("list and CSV export use the active organization role, never the global user role", () => {
    const routes = read("server/routes/quotes.routes.ts");
    const listRoute = routes.slice(routes.indexOf('operations.register(quoteListOperation)'), routes.indexOf('app.get("/api/quotes/export.csv"'));
    const exportRoute = routes.slice(routes.indexOf('app.get("/api/quotes/export.csv"'), routes.indexOf('app.get("/api/quotes/:id/pdf"'));

    expect(listRoute).toContain("operations.read(operation.id, actor,");
    expect(listRoute).toContain("staffActorFromRequest(req)");
    expect(exportRoute).toContain("normalizeRole(req.actorOrgRole ?? req.orgRole)");
    expect(listRoute).not.toContain("req.user.role");
    expect(exportRoute).not.toContain("req.user.role");
  });

});
