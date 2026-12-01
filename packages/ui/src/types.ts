/**
 * @one/ui public prop interfaces — FROZEN with the contract (packages/contract/FROZEN.json records its hash).
 * Components implementing these live in ./components/*. Modules import everything from "@one/ui".
 */
import type { ReactNode, ButtonHTMLAttributes, InputHTMLAttributes, TextareaHTMLAttributes, SelectHTMLAttributes } from "react";

export type Tone = "neutral" | "accent" | "success" | "warning" | "danger";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md";
  /** Render as a Next <Link> when set. */
  href?: string;
  icon?: string;
  loading?: boolean;
}
export type InputProps = InputHTMLAttributes<HTMLInputElement>;
export type TextareaProps = TextareaHTMLAttributes<HTMLTextAreaElement>;
export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  options: { value: string; label: string }[];
}
export interface FieldProps {
  label: string;
  /** id of the control, for <label htmlFor>. */
  htmlFor?: string;
  hint?: string;
  error?: string;
  children: ReactNode;
}
export interface SwitchProps {
  name?: string;
  checked?: boolean;
  defaultChecked?: boolean;
  onChange?: (checked: boolean) => void;
  label?: string;
  disabled?: boolean;
}
export interface BadgeProps { tone?: Tone; children: ReactNode }
export interface AvatarProps { name: string; src?: string | null; size?: "xs" | "sm" | "md"; agent?: boolean }
export interface CardProps { title?: string; description?: string; actions?: ReactNode; children?: ReactNode; className?: string }
export interface PageHeaderProps {
  title: string; description?: string; actions?: ReactNode; breadcrumbs?: { label: string; href?: string }[];
  /** 1.3.7: shown before the title (e.g. a record's large avatar). */
  leading?: ReactNode;
  /** 1.3.7: inside the header below the title/description (e.g. badges, owner line). */
  children?: ReactNode;
}
export interface EmptyStateProps { icon?: string; title: string; description?: string; action?: ReactNode }
export interface TabsProps { tabs: { label: string; href: string; active?: boolean; count?: number }[] }
export interface IconProps { name: string; size?: number; className?: string }

export interface DataTableColumn<T> {
  key: string;
  header: string;
  /** Default: String(row[key]). */
  cell?: (row: T) => ReactNode;
  /** Value used for sorting and filtering. Default row[key]. */
  value?: (row: T) => string | number | null;
  sortable?: boolean;
  align?: "left" | "right";
  /** Hide below the md breakpoint. */
  hideOnMobile?: boolean;
}
export interface DataTableProps<T> {
  columns: DataTableColumn<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  /** Whole row links here when set. */
  rowHref?: (row: T) => string;
  /** Shows a filter box filtering on all column values. */
  filterable?: boolean;
  empty?: ReactNode;
  /** Optional selection checkboxes; called with selected keys. */
  onSelectionChange?: (keys: string[]) => void;
}

export interface KanbanColumn { id: string; title: string; tone?: Tone; /** shown in header, e.g. "$12,400" */ meta?: ReactNode } // 1.3.7: ReactNode (was string), e.g. bold total + likely
export interface KanbanItem { id: string; columnId: string }
export interface KanbanProps<T extends KanbanItem> {
  columns: KanbanColumn[];
  items: T[];
  renderCard: (item: T) => ReactNode;
  /** Called after a drop (drag-and-drop on desktop; "Move to" menu on touch). Optimistic in the UI. */
  onMove?: (itemId: string, toColumnId: string, toIndex: number) => void | Promise<void>;
  cardHref?: (item: T) => string;
}

export interface EditorProps {
  /** Form field name; the markdown value is submitted under it. */
  name?: string;
  defaultValue?: string;
  placeholder?: string;
  onChange?: (markdown: string) => void;
  /** Rows of the textarea. */
  rows?: number;
  /** Called on Cmd/Ctrl+Enter. */
  onSubmit?: (markdown: string) => void;
}

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  size?: "sm" | "md" | "lg";
}

export interface ToastOptions { tone?: Tone; description?: string; durationMs?: number }

/* ───────────── app shell ───────────── */

export interface ShellModule {
  id: string;
  name: string;
  icon: string;
  href: string;
  description?: string;
}
export interface ShellNavItem { label: string; href: string; icon?: string; active?: boolean; badge?: number }
export interface CommandItem { id: string; label: string; href: string; group: string; icon?: string; keywords?: string }

export interface AppShellProps {
  workspace: { slug: string; name: string };
  /** Other workspaces of the user (switcher). */
  workspaces: { slug: string; name: string }[];
  /** Active modules, in order. The shell must stay clean with 4-12 modules. */
  modules: ShellModule[];
  /** Current module id, or null on core pages (home, settings). */
  currentModuleId: string | null;
  /** Title for the contextual nav panel (module name or "Settings"). */
  navTitle: string;
  /** Contextual nav for the current module or core page. */
  nav: ShellNavItem[];
  user: { name: string; email: string; avatarUrl?: string | null };
  unreadNotifications: number;
  /** Static command palette items (modules, nav, settings, actions). */
  commands: CommandItem[];
  /** GET endpoint returning { hits: { title, url, module, snippet }[] } for ?q= */
  searchUrl: string;
  /** Server action or URL to sign out (form POST target). */
  signOutAction: string | ((formData: FormData) => void | Promise<void>);
  children: ReactNode;
}
