/**
 * Operator control of a remote computer (src/server/routes/computer-operator.ts): files, computer
 * use, SSH through the tailnet, operator terminals.
 */

export type ComputerFileType = "file" | "dir" | "link" | "other";

export interface ComputerFileEntry {
  name: string;
  path: string;
  type: ComputerFileType;
  size: number;
  /** sizes=1: everything under a directory (same disk). */
  totalSize?: number;
  mtime: string;
  mode: string;
  target?: string;
  /** A mount point. */
  mount?: boolean;
  /** Under /volumes (a Polpo volume). */
  volume?: boolean;
}

export interface ComputerDirListing {
  path: string;
  parent?: string;
  entries: ComputerFileEntry[];
  truncated: boolean;
  disk?: { mount: string; sizeBytes: number; usedBytes: number; availBytes: number; usedPercent: number };
  mounts: string[];
  sizes?: "computed" | "partial";
}

export interface ComputerFilePreview {
  path: string;
  size: number;
  mtime: string;
  binary: boolean;
  truncated: boolean;
  text?: string;
  mime: string;
}

export type ComputerInputAction = "click" | "double_click" | "right_click" | "move" | "type" | "key" | "scroll";

export interface ComputerInput {
  action: ComputerInputAction;
  x?: number;
  y?: number;
  text?: string;
  keys?: string;
  direction?: "up" | "down" | "left" | "right";
  amount?: number;
}

export interface ComputerSshStatus {
  computerId: string;
  enabled: boolean;
  allowed: string[];
  state: "on" | "off" | "machine-off" | "unavailable" | "error";
  node?: string;
  dnsName?: string;
  tailnetIp?: string;
  user?: string;
  /** `ssh <user>@<node>`, from a tailnet device. */
  command?: string;
  /** The rule to add to the tailnet policy's "ssh" list. */
  policyRule?: { action: "accept"; src: string[]; dst: string[]; users: string[] };
  egress?: boolean;
  checkedAt: string;
  error?: string;
  note?: string;
}

export interface ComputerTerminalSession {
  computerId: string;
  sessionId: string;
  openedBy: string;
  startedAt: string;
  clients: number;
}
