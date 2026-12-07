import type { ViewRole } from '@studio/events';

const senders = new WeakMap<object, Exclude<ViewRole, 'tab'>>();
export function registerViewSender(sender: object, role: Exclude<ViewRole, 'tab'>): void { senders.set(sender, role); }
export function registeredViewRole(sender: object): ViewRole | undefined { return senders.get(sender); }
export function registerStudioChromeSender(sender: object): void { registerViewSender(sender, 'chrome'); }
export function registerTaskManagerSender(sender: object): void { registerViewSender(sender, 'taskManager'); }
export function isTaskManagerSender(sender: object): boolean { return registeredViewRole(sender) === 'taskManager'; }
export function isStudioChromeSender(sender: object): boolean { return registeredViewRole(sender) === 'chrome'; }
