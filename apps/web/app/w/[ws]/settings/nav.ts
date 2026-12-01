export const settingsNav = (base: string) => [
  { label: "General", href: `${base}/settings`, icon: "sliders-horizontal", permission: undefined as string | undefined },
  { label: "Your account", href: `${base}/settings/account`, icon: "circle-user", permission: undefined },
  { label: "Members", href: `${base}/settings/members`, icon: "users", permission: "core.members.view" },
  { label: "Roles", href: `${base}/settings/roles`, icon: "shield", permission: "core.roles.manage" },
  { label: "Apps", href: `${base}/settings/apps`, icon: "layout-grid", permission: "core.modules.manage" },
  { label: "AI", href: `${base}/settings/ai`, icon: "sparkles", permission: undefined },
  { label: "Notifications", href: `${base}/settings/notifications`, icon: "mail", permission: undefined },
  { label: "Activity", href: `${base}/settings/activity`, icon: "list-todo", permission: "core.audit.view" },
];
