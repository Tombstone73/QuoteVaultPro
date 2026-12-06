// Native effects at 7135f99d8. These selectors are not staff operation bindings.
const guard={'server/tenantContext.ts':['existingTenantContext','resolveTenantContext'], 'server/routes.ts':['requireOrgOwnerAdmin']};
const slots={'server/operations/settingsCapture.ts':['settingsCapture','capturedSettingsInput','settingsReceiptOwner']};
const delivery={'server/operations/nativeBrowserDelivery.ts':['defineBrowserHandoff','bindBrowserSession','deliverToBrowser']};
export const attendedPrivateSites=[
  ['POST /api/me/active-org','The browser chooses an eligible membership, persists lastActiveOrgId and writes platform audit. Opening the selector only issues a single-use handoff; it neither picks the org nor switches chat.',{
    'server/routes/me.ts':['call:app.use','setActiveOrgBodySchema','getUserId'],
    'server/operations/organizationSelector.ts':['setBrowserActiveOrg','requireMembership','openMembershipSelector','handoff'],
    'server/operations/organizationDiscovery.ts':['eligibleMembership'],...delivery,
    'client/src/lib/api/me.ts':['setActiveOrg'],'client/src/pages/SelectOrgPage.tsx':['SelectOrgPage'],'client/src/components/OrgSwitcher.tsx':['OrgSwitcher'],
  },'8220488f2f00e5f31c1084977f04f64b0920144ef1cb5822a71c53990e9b7311','router.post /active-org'],
  ['POST /api/local-bridge/admin/receive-credential','Only the confirming browser redeems the locked receipt, after session, actor, role, expiry, active agent and credential-hash checks. Activation already happened in activateAgent. Redemption completes the delivery record; it is not activation credit.',{
    'server/routes/localBridge.routes.ts':['json','POST /api/local-bridge/admin/agents/:id/issue-credential'],...guard,...delivery,
    'server/operations/localBridgeAdmin.ts':['receiveBrowserCredential','activateAgent','currentAdmin','pendingFilter','credentialHash','variable:delivery','credentialDeliveryPath'],
    'client/src/pages/settings/LocalBridgeSettings.tsx':['receive','issue'],
  },'e35d46a892cfb508320d031bc2934e5877fe1d5adf5c2936031a8ad95adee349'],
  ['POST /api/local-bridge/admin/destinations/capture','CustomerForm submits a human-entered path for an expiring actor/org-scoped handle. Only the separate protected saveDestination writes the folder.',{
    'server/routes/localBridge.routes.ts':['capture','json','execute','POST /api/local-bridge/admin/destinations'],...guard,...slots,
    'server/operations/localBridgeAdmin.ts':['folderInput','folderCapture','saveDestination'],
    'client/src/components/customer-form.tsx':['captureArtFolder'],
  },'d1d713e97faaecc9832ee1f1cb603c465f0f25f130e6432c87afc402c1d53679'],
  ['POST /api/ai/settings/input','Authenticated private input capture returns an expiring handle, not a settings edit. The native Save control uses PATCH, capturing and executing ai.edit_settings in its own handler.',{
    'server/routes/aiFoundation.routes.ts':['PATCH /api/ai/settings','fail'],...guard,...slots,
    'server/operations/aiAdministration.ts':['captureAiSettings','inputs','aiAdminPolicy','activeStaff','editAiSettings'],
    'shared/aiFoundationContracts.ts':['aiSettingsUpdateSchema'],
    'client/src/pages/settings/ai.tsx':['saveAiSettings','buildAiSettingsPayload'],
  },'a54a312963ddbc6c9c74b620007ac674f774921d8f4b8d28aad7be369852f29c'],
];
