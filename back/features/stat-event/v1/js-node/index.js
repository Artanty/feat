/**
 * stat-event feature — feat-router entry (js-node, v1).
 *
 * This file exists only so feat's router has its required `index.*` entry. The feature
 * is loaded REMOTELY by the backend-slots loader (FEAT_STAT_EVENT_SLOT row) — consumers
 * carry no copy of it.
 */
export { attach, attachStatEvent, buildStatEventRequest, identitySkipReason, fireStatEvent } from './stat-event.js';
