/** A connector to sign in to, asked in a chat (connector_connect): a button instead of a raw link. */
import { Link } from "react-router-dom";
import { ExternalLink, Plug } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import type { ConnectorSignIn } from "@/lib/connector-connect";

export function ConnectorConnectChatCard({ signIn }: { signIn: ConnectorSignIn }) {
  const label = signIn.id ? `${signIn.id}${signIn.account ? ` · ${signIn.account}` : ""}` : "the connector";
  return (
    <Card className="mt-3 gap-0 border-border/40 bg-card/80 py-0" data-testid="connector-connect-card">
      <CardContent className="flex flex-wrap items-center gap-3 p-3">
        <Plug className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-foreground">Connect {label}</p>
          <p className="text-micro text-muted-foreground">Sign in and allow it; the link is valid about 10 minutes.</p>
        </div>
        <div className="flex gap-2">
          <Button size="sm" asChild>
            <a href={signIn.url} target="_blank" rel="noopener noreferrer"><ExternalLink className="h-3.5 w-3.5" /> Sign in</a>
          </Button>
          <Button size="sm" variant="ghost" asChild>
            <Link to="/connectors">Connectors</Link>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
