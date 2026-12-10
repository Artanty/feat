/**
 * deploy-verify feature — feat-router entry (js-node, v2).
 *
 * This file exists only so feat's router has its required `index.*` entry. The feature
 * is loaded REMOTELY by the backend-slots loader (FEAT_DEPLOY_VERIFY_SLOT=route) —
 * consumers carry no copy of it.
 */
export {
  kind, defaultMount, routes,
  buildVerifyConfig, parseVerifyRequest, versionJsonUrl, pollVersion,
  runVerifyJob, terminalEvent, fireEvent, createDeployVerifyHandler,
} from './deploy-verify.js';
