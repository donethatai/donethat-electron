function shouldSendGenericPortalToken(pendingPortalBridge) {
  if (!pendingPortalBridge) return true;
  return !pendingPortalBridge.logout && !pendingPortalBridge.customToken;
}

function drainPendingPortalBridge(pendingPortalBridge) {
  const actions = [];
  let suppressGenericTokenSync = false;

  if (!pendingPortalBridge) {
    return { actions, suppressGenericTokenSync };
  }

  if (pendingPortalBridge.logout) {
    actions.push({ type: 'logout' });
    pendingPortalBridge.logout = false;
  }

  if (pendingPortalBridge.customToken) {
    actions.push({ type: 'customToken', payload: pendingPortalBridge.customToken });
    pendingPortalBridge.customToken = null;
    suppressGenericTokenSync = true;
  }

  if (pendingPortalBridge.logTime) {
    actions.push({ type: 'logTime' });
    pendingPortalBridge.logTime = false;
  }

  if (pendingPortalBridge.reauthResult) {
    actions.push({ type: 'reauthResult', payload: pendingPortalBridge.reauthResult });
    pendingPortalBridge.reauthResult = null;
  }

  if (pendingPortalBridge.workToolGrant) {
    actions.push({ type: 'workToolGrant', payload: pendingPortalBridge.workToolGrant });
    pendingPortalBridge.workToolGrant = null;
  }

  return { actions, suppressGenericTokenSync };
}

module.exports = {
  drainPendingPortalBridge,
  shouldSendGenericPortalToken
};
