import agent from './locales/ru/agent.json' with { type: 'json' };
import agentStatus from './locales/ru/agentStatus.json' with { type: 'json' };
import app from './locales/ru/app.json' with { type: 'json' };
import appRun from './locales/ru/appRun.json' with { type: 'json' };
import artifact from './locales/ru/artifact.json' with { type: 'json' };
import astryx from './locales/ru/astryx.json' with { type: 'json' };
import blank from './locales/ru/blank.json' with { type: 'json' };
import canvas from './locales/ru/canvas.json' with { type: 'json' };
import chat from './locales/ru/chat.json' with { type: 'json' };
import cloudUpdate from './locales/ru/cloudUpdate.json' with { type: 'json' };
import code from './locales/ru/code.json' with { type: 'json' };
import codebase from './locales/ru/codebase.json' with { type: 'json' };
import diag from './locales/ru/diag.json' with { type: 'json' };
import errorBoundary from './locales/ru/errorBoundary.json' with { type: 'json' };
import firstRun from './locales/ru/firstRun.json' with { type: 'json' };
import frame from './locales/ru/frame.json' with { type: 'json' };
import github from './locales/ru/github.json' with { type: 'json' };
import gitStatus from './locales/ru/gitStatus.json' with { type: 'json' };
import machine from './locales/ru/machine.json' with { type: 'json' };
import menu from './locales/ru/menu.json' with { type: 'json' };
import notifications from './locales/ru/notifications.json' with { type: 'json' };
import onboarding from './locales/ru/onboarding.json' with { type: 'json' };
import project from './locales/ru/project.json' with { type: 'json' };
import projects from './locales/ru/projects.json' with { type: 'json' };
import projectSetup from './locales/ru/projectSetup.json' with { type: 'json' };
import quit from './locales/ru/quit.json' with { type: 'json' };
import rail from './locales/ru/rail.json' with { type: 'json' };
import report from './locales/ru/report.json' with { type: 'json' };
import reset from './locales/ru/reset.json' with { type: 'json' };
import settings from './locales/ru/settings.json' with { type: 'json' };
import setup from './locales/ru/setup.json' with { type: 'json' };
import sidebar from './locales/ru/sidebar.json' with { type: 'json' };
import tabs from './locales/ru/tabs.json' with { type: 'json' };
import taskManager from './locales/ru/taskManager.json' with { type: 'json' };
import telemetry from './locales/ru/telemetry.json' with { type: 'json' };
import tips from './locales/ru/tips.json' with { type: 'json' };
import topbar from './locales/ru/topbar.json' with { type: 'json' };
import tour from './locales/ru/tour.json' with { type: 'json' };
import update from './locales/ru/update.json' with { type: 'json' };
import workspace from './locales/ru/workspace.json' with { type: 'json' };
import { edition } from './edition/cloud.js';
import type { StringKey } from './strings.js';

export const ru: Readonly<Partial<Record<StringKey, string>>> = {
  ...agent, ...agentStatus, ...app, ...appRun, ...artifact, ...astryx, ...blank, ...canvas, ...chat, ...cloudUpdate, ...code, ...codebase, ...diag, ...errorBoundary, ...firstRun, ...frame, ...github, ...gitStatus, ...machine, ...menu, ...notifications, ...onboarding, ...project, ...projects, ...projectSetup, ...quit, ...rail, ...report, ...reset, ...settings, ...setup, ...sidebar, ...tabs, ...taskManager, ...telemetry, ...tips, ...topbar, ...tour, ...update, ...workspace,
  ...edition.ru,
};
