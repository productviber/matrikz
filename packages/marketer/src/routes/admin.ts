/**
 * Admin route barrel.
 *
 * Keeps public imports stable while handlers are organized by domain.
 */

export * from './admin/dashboard';
export * from './admin/admin-lib';
export * from './admin/emails';
export * from './admin/contacts';
export * from './admin/share';
export * from './admin/outbound';
export * from './admin/metrics';
export * from './admin/skrip';
export * from './admin/agentic';
export * from './admin/governance';
export { handleBrandsAdmin } from './admin/brands';
export { handleBrandsScreen } from './admin/brands-screen';
export { handleDoNotEmail } from './admin/do-not-email';
