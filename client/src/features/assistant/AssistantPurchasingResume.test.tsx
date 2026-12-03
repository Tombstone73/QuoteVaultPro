import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, jest, test } from "@jest/globals";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AssistantDock } from "./AssistantWorkspace";
import { AssistantWorkspaceProvider, useAssistantWorkspace } from "./AssistantWorkspaceProvider";
import { apiRequest } from "@/lib/queryClient";

jest.mock("@/lib/apiConfig", () => ({apiUrl: (path:string) => path}));
jest.mock("react-router-dom", () => ({useLocation: () => ({pathname:"/assistant"})}));
jest.mock("@/hooks/useAuth", () => ({useAuth: () => ({isAuthenticated:true,isPortalCustomer:false})}));
jest.mock("@/hooks/use-mobile", () => ({useIsMobile: () => false}));
jest.mock("@/lib/queryClient", () => ({...jest.requireActual<typeof import("@/lib/queryClient")>("@/lib/queryClient"), apiRequest:jest.fn()}));

(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT = true;
const response = (data:unknown) => ({json:async () => ({success:true,data})}) as Response;
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve,0)); });
const source = {reviewId:"review",sourceAttachmentId:"12400000-0000-4000-b000-000000000123"};
const review = {kind:"missing_information",title:"Review",summary:"Check units",sourceLinks:[]};
const question = {...review,details:{reviewKind:"vendor_purchasing",sourceAttachmentId:source.sourceAttachmentId,parameters:[{label:"Line 1",value:"Film"}],unitDecision:{...source,expectedVersion:3,lineIndex:0,materialId:"film",question:"One roll?",stage:"question",canConfirm:true}}};
const marker = {...review,summary:"Continue preparing this draft",details:{...source,reviewKind:"vendor_purchasing",continuePreparation:true,expectedVersion:4}};
const list = "/api/assistant/conversations";

test.each(["resume", "turn failed", "click failed", "switched", "superseded", "other turn", "wrong revision", "wrong source", "wrong review", "ambiguous steps", "already persisted"])("explicit purchasing click: %s", async scenario => {
  Object.defineProperty(globalThis.crypto,"randomUUID",{configurable:true,value:() => "resume-request"});
  const client = new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity},mutations:{retry:false}}});
  const record = {id:"record",role:"assistant",content:"Review",createdAt:"2026-12-01T00:00:00Z",structuredCards:[scenario === "already persisted" ? marker : question]};
  let detail = {id:"chat",title:"Review",status:"active",messages:[record]};
  const other = {...detail,id:"other",title:"Other",messages:[]};
  client.setQueryData(["/api/assistant/capabilities"],{enabled:true,conversationsEnabled:true,toolsEnabled:true});
  client.setQueryData([list,"active"],[detail,other]); client.setQueryData([list,"archived"],[]);
  for (const chat of [detail,other]) {client.setQueryData([list,chat.id],chat);client.setQueryData([list,chat.id,"plans"],[]);}
  let finish!: (value:Response) => void, fail!: (error:unknown) => void;
  const committed = new Promise<Response>((resolve,reject) => {finish=resolve;fail=reject;});
  let finishStaffTurn!: (value:Response) => void;
  const staffTurn = new Promise<Response>(resolve => {finishStaffTurn=resolve;});
  const api = jest.mocked(apiRequest).mockReset().mockImplementation(async (method,path) => {
    if (method === "GET") return response(path===`${list}/chat` ? detail : path===`${list}/other` ? other : path===list ? [detail,other] : []);
    if (path===`${list}/chat/vendor-purchasing-interactions`) return committed;
    if (path===`${list}/chat/turns`) {
      if (scenario === "other turn") return staffTurn;
      if (scenario === "turn failed") throw Error("offline");
      detail={...detail,messages:[...detail.messages,{...record,id:"next",content:"Review complete",structuredCards:[]}]};
      return response({status:"responded",message:{id:"next"},correlationId:"correlation"});
    }
    throw Error(`Unexpected request ${method} ${path}`);
  });
  let workspace!: ReturnType<typeof useAssistantWorkspace>;
  function Dock() {workspace=useAssistantWorkspace(); return <AssistantDock side="right" />;}
  const host=document.createElement("div"); document.body.appendChild(host);
  const root=createRoot(host);
  const posts=() => api.mock.calls.filter(call=>call[0]==="POST");
  try {
    await act(async()=>root.render(<QueryClientProvider client={client}><AssistantWorkspaceProvider><Dock /></AssistantWorkspaceProvider></QueryClientProvider>));
    act(()=>workspace.setDraft("Unsent staff note"));
    expect(posts()).toHaveLength(0);
    if (scenario === "already persisted") {expect(host.textContent).toContain(marker.summary);return;}
    const yes=Array.from(host.querySelectorAll("button")).find(b=>b.textContent==="Yes")!;
    act(()=>{yes.click();yes.click();}); await flush();
    expect(posts().map(call=>call[1])).toEqual([`${list}/chat/vendor-purchasing-interactions`]);
    if (scenario === "switched") {act(()=>workspace.setActiveConversationId("other"));act(()=>workspace.setActiveConversationId("chat"));}
    if (scenario === "other turn") {act(()=>{void workspace.sendOrdinaryTurn("Staff follow-up", false);}); await flush();}
    const returned = {...marker,details:{...marker.details,
      ...(scenario === "wrong revision" && {expectedVersion:5}), ...(scenario === "wrong source" && {sourceAttachmentId:"other"}), ...(scenario === "wrong review" && {reviewId:"other"})}};
    const cards = scenario === "ambiguous steps" ? [returned,question] : [returned];
    detail={...detail,messages:[{...record,structuredCards:cards}]};
    if (scenario === "superseded") act(()=>{client.setQueryData([list,"chat"],{...detail,messages:[{...record,id:"new-record"}]});});
    if (scenario === "click failed") fail({status:409}); else finish(response({cards,content:returned.summary}));
    await flush(); await flush();
    const resumes = scenario === "resume" || scenario === "turn failed";
    expect(posts().map(call=>call[1])).toEqual([`${list}/chat/vendor-purchasing-interactions`,...(resumes || scenario === "other turn" ? [`${list}/chat/turns`] : [])]);
    if (scenario === "other turn") {expect(posts()[1][2]).toMatchObject({message:"Staff follow-up"}); finishStaffTurn(response({status:"responded",message:{id:"staff-reply"}})); await flush();}
    if (resumes) {
      const body=posts()[1][2] as {message:string;attachmentIds?:string[]};
      expect(body.message).toBe("Continue preparing this draft."); expect(body.attachmentIds ?? []).toEqual([]);
    }
    expect(workspace.draft).toBe("Unsent staff note");
    expect(host.querySelector('button[aria-label^="GO:"]')).toBeNull();
    if (scenario === "turn failed") expect(host.textContent).toContain("did not complete");
    if (scenario === "resume") expect(host.textContent).toContain("Review complete");
  } finally {act(()=>root.unmount());client.clear();host.remove();}
});
