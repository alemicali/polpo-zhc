/**
 * ComputerOperatorPanel — a person operating a remote computer (Daytona, E2B) from its page:
 * «Terminale» (a shell), «File» (browse, preview, upload, download, move, delete, disk usage),
 * «Desktop» (Daytona v2: screenshots, clicks, typing, keys, open a URL while holding control) and
 * «SSH» (Tailscale SSH from the person's tailnet devices).
 *
 * The terminal stays mounted (an open terminal keeps its connection while another tab is
 * shown); the other tabs load when opened.
 */
import { useState } from "react";
import { FolderOpen, KeyRound, Monitor, SquareTerminal } from "lucide-react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { ComputerDetail } from "@/lib/computers-api";
import { ComputerDesktopTab } from "./computer-desktop-tab";
import { ComputerFilesTab } from "./computer-files-tab";
import { agentWorking } from "@/lib/computer-operator-utils";
import { ComputerSshTab } from "./computer-ssh-tab";
import { ComputerTerminalTab } from "./computer-terminal-tab";

type Tab = "terminal" | "files" | "desktop" | "ssh";

export function ComputerOperatorPanel({ computer }: { computer: ComputerDetail }) {
  const [tab, setTab] = useState<Tab>("terminal");
  const hasDesktop = computer.kind === "daytona" && computer.providerApi === "v2";
  const busy = agentWorking(computer);

  return (
    <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}className="min-w-0" data-testid="computer-operator-panel">
      <TabsList className="w-full max-w-full overflow-x-auto sm:w-fit">
        <TabsTrigger value="terminal" data-testid="computer-operator-tab-terminal"><SquareTerminal /> Terminale</TabsTrigger>
        <TabsTrigger value="files" data-testid="computer-operator-tab-files"><FolderOpen /> File</TabsTrigger>
        {hasDesktop && <TabsTrigger value="desktop" data-testid="computer-operator-tab-desktop"><Monitor /> Desktop</TabsTrigger>}
        <TabsTrigger value="ssh" data-testid="computer-operator-tab-ssh"><KeyRound /> SSH</TabsTrigger>
      </TabsList>
      <TabsContent value="terminal" forceMount hidden={tab !== "terminal"} className="min-w-0 pt-1">
        <ComputerTerminalTab computerId={computer.id} agentBusy={busy} active={tab === "terminal"} />
      </TabsContent>
      <TabsContent value="files" className="min-w-0 pt-1">
        <ComputerFilesTab computerId={computer.id} />
      </TabsContent>
      {hasDesktop && (
        <TabsContent value="desktop" className="min-w-0 pt-1">
          <ComputerDesktopTab computerId={computer.id} />
        </TabsContent>
      )}
      <TabsContent value="ssh" className="min-w-0 pt-1">
        <ComputerSshTab computerId={computer.id} />
      </TabsContent>
    </Tabs>
  );
}
