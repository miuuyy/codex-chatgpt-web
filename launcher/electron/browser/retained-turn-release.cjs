function releaseRetainedConversation(host, conversationKey, scope = {}) {
  const scopedProvider = typeof scope?.providerId === "string" && scope.providerId.trim()
    ? scope.providerId.trim()
    : typeof scope?.provider === "string" && scope.provider.trim()
      ? scope.provider.trim()
      : null;
  const scopedProfile = typeof scope?.profileId === "string" && scope.profileId.trim()
    ? scope.profileId.trim().toLowerCase()
    : null;
  const scopedConnector = typeof scope?.connectorIdentity === "string" && scope.connectorIdentity.trim()
    ? scope.connectorIdentity
    : null;
  const requirePersistedConversationId = scope?.requirePersistedConversationId === true;

  const retained = [...host.turnTabs.values()].filter((tab) => {
    if (tab.status !== "ready" || tab.conversationKey !== conversationKey) return false;
    if (scopedProvider && (tab.provider || host?.provider || "m365") !== scopedProvider) return false;
    if (scopedProfile && (tab.profileId || "default") !== scopedProfile) return false;
    if (scopedConnector && tab.connectorIdentity !== scopedConnector) return false;
    if (requirePersistedConversationId && !tab.conversationId) return false;
    return true;
  });
  for (const tab of retained) {
    host.removeTurnTab(tab, false);
    host.logger.info("browser.tab_released", {
      tabId: tab.id,
      traceId: tab.traceId,
      status: tab.status,
      reason: "retained_conversation_superseded",
    });
  }
  return retained.length;
}

module.exports = { releaseRetainedConversation };
