"use client";

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BellIcon,
  ExternalLinkIcon,
  Loader2Icon,
  RefreshCwIcon,
  ShieldOffIcon,
  SlackIcon,
} from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  SLACK_EVENT_METADATA,
  SLACK_NOTIFICATION_EVENTS,
  type SlackNotificationEventType,
} from "@/modules/notifications/types";
import { useTRPC } from "@/trpc/client";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@/trpc/routers/_app";

type Destination =
  inferRouterOutputs<AppRouter>["notifications"]["listDestinations"][number];
type Delivery =
  inferRouterOutputs<AppRouter>["notifications"]["listDeliveries"][number];

const OAUTH_BANNER_MESSAGES: Record<string, { type: "success" | "error"; text: string }> = {
  connected: {
    type: "success",
    text: "Slack workspace connected. Select a channel and choose which events to send.",
  },
  cancelled: {
    type: "error",
    text: "Slack authorization was cancelled.",
  },
  invalid_state: {
    type: "error",
    text: "Slack authorization state could not be verified. Please try again.",
  },
  oauth_failed: {
    type: "error",
    text: "Slack authorization failed. Please retry or use an Incoming Webhook URL.",
  },
  not_configured: {
    type: "error",
    text: "Slack OAuth credentials are not configured on this server.",
  },
};

function DestinationCard({
  destination,
  onUpdated,
}: {
  destination: Destination;
  onUpdated: () => void;
}) {
  const trpc = useTRPC();
  const [selectedEvents, setSelectedEvents] = useState<
    SlackNotificationEventType[]
  >(destination.enabledEvents);
  const [channelId, setChannelId] = useState<string>(
    destination.channelId ?? ""
  );
  const [channelName, setChannelName] = useState<string>(
    destination.channelName ?? ""
  );
  const [loadChannels, setLoadChannels] = useState(false);

  const channelsQuery = useQuery({
    ...trpc.notifications.listOAuthChannels.queryOptions({
      integrationId: destination.id,
    }),
    enabled:
      destination.authMode === "oauth" &&
      destination.status === "active" &&
      loadChannels,
  });

  const updateMutation = useMutation(
    trpc.notifications.updateDestination.mutationOptions({
      onSuccess: () => {
        toast.success("Slack notification preferences saved.");
        onUpdated();
      },
      onError: (err) => toast.error(err.message),
    })
  );

  const revokeMutation = useMutation(
    trpc.notifications.revokeDestination.mutationOptions({
      onSuccess: () => {
        toast.success("Slack integration revoked. Future sends are stopped.");
        onUpdated();
      },
      onError: (err) => toast.error(err.message),
    })
  );

  const toggleEvent = (eventType: SlackNotificationEventType, checked: boolean) => {
    setSelectedEvents((prev) =>
      checked
        ? Array.from(new Set([...prev, eventType]))
        : prev.filter((item) => item !== eventType)
    );
  };

  const isRevoked = destination.status === "revoked";

  return (
    <div className="rounded-lg border p-4 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-medium text-sm">
              {destination.teamName || "Slack Workspace"}
            </span>
            <Badge variant={isRevoked ? "destructive" : "secondary"}>
              {isRevoked ? "Revoked" : "Active"}
            </Badge>
            <Badge variant="outline">
              {destination.authMode === "oauth" ? "OAuth" : "Webhook"}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground break-all">
            {destination.channelName ? `${destination.channelName} · ` : ""}
            {destination.maskedDestination}
          </p>
        </div>

        {!isRevoked && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={revokeMutation.isPending}
            onClick={() => revokeMutation.mutate({ id: destination.id })}
          >
            {revokeMutation.isPending ? (
              <Loader2Icon className="size-4 animate-spin" />
            ) : (
              <ShieldOffIcon className="size-4 text-destructive" />
            )}
            Revoke
          </Button>
        )}
      </div>

      {!isRevoked && destination.authMode === "oauth" && (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <Label>Destination Channel</Label>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setLoadChannels(true)}
            >
              Load channels
            </Button>
          </div>
          {channelsQuery.data ? (
            <Select
              value={channelId}
              onValueChange={(value) => {
                setChannelId(value);
                const found = channelsQuery.data.find((ch) => ch.id === value);
                if (found) setChannelName(found.name);
              }}
            >
              <SelectTrigger>
                <SelectValue placeholder="Select a Slack channel" />
              </SelectTrigger>
              <SelectContent>
                {channelsQuery.data.map((ch) => (
                  <SelectItem key={ch.id} value={ch.id}>
                    {ch.name} {ch.isPrivate ? "(private)" : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <p className="text-xs text-muted-foreground">
              Current channel: {channelName || "Not selected yet"}
            </p>
          )}
        </div>
      )}

      <div className="space-y-2">
        <p className="text-xs font-medium text-muted-foreground">
          Subscribed lifecycle events (opt-in)
        </p>
        <div className="grid gap-2 sm:grid-cols-2">
          {SLACK_NOTIFICATION_EVENTS.map((eventType) => {
            const meta = SLACK_EVENT_METADATA[eventType];
            const checkboxId = `${destination.id}-${eventType}`;
            return (
              <label
                key={eventType}
                htmlFor={checkboxId}
                className="flex items-start gap-2 rounded-md border p-2.5 text-sm cursor-pointer"
              >
                <Checkbox
                  id={checkboxId}
                  disabled={isRevoked}
                  checked={selectedEvents.includes(eventType)}
                  onCheckedChange={(checked) =>
                    toggleEvent(eventType, checked === true)
                  }
                />
                <span className="leading-tight">
                  <span className="block font-medium text-xs">
                    {meta.label}
                  </span>
                  <span className="block text-xs text-muted-foreground mt-0.5">
                    {meta.description}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
      </div>

      {!isRevoked && (
        <Button
          type="button"
          size="sm"
          disabled={updateMutation.isPending}
          onClick={() =>
            updateMutation.mutate({
              id: destination.id,
              enabledEvents: selectedEvents,
              channelId: channelId || null,
              channelName: channelName || null,
            })
          }
        >
          {updateMutation.isPending && (
            <Loader2Icon className="size-4 animate-spin" />
          )}
          Save Preferences
        </Button>
      )}
    </div>
  );
}

function deliveryStatusBadge(status: Delivery["status"]) {
  switch (status) {
    case "sent":
      return <Badge variant="secondary">Sent</Badge>;
    case "failed":
      return <Badge variant="destructive">Failed</Badge>;
    case "skipped":
      return <Badge variant="outline">Skipped</Badge>;
    default:
      return <Badge variant="outline">Pending</Badge>;
  }
}

export const SlackNotificationsCard = ({
  initialSlackStatus,
}: {
  initialSlackStatus?: string;
}) => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  const [webhookUrl, setWebhookUrl] = useState("");
  const [channelName, setChannelName] = useState("#meetings");
  const [teamName, setTeamName] = useState("");
  const [newEvents, setNewEvents] = useState<SlackNotificationEventType[]>([]);

  useEffect(() => {
    if (!initialSlackStatus) return;
    const msg = OAUTH_BANNER_MESSAGES[initialSlackStatus];
    if (!msg) return;
    if (msg.type === "success") toast.success(msg.text);
    else toast.error(msg.text);
  }, [initialSlackStatus]);

  const destinationsQuery = useQuery(
    trpc.notifications.listDestinations.queryOptions()
  );
  const deliveriesQuery = useQuery(
    trpc.notifications.listDeliveries.queryOptions({})
  );
  const previewsQuery = useQuery(
    trpc.notifications.getPayloadPreviews.queryOptions()
  );
  const oauthStatusQuery = useQuery(
    trpc.notifications.getOAuthStatus.queryOptions()
  );

  const refreshAll = () => {
    queryClient.invalidateQueries({
      queryKey: trpc.notifications.listDestinations.queryKey(),
    });
    queryClient.invalidateQueries({
      queryKey: trpc.notifications.listDeliveries.queryKey({}),
    });
  };

  const connectWebhookMutation = useMutation(
    trpc.notifications.connectWebhook.mutationOptions({
      onSuccess: () => {
        toast.success("Slack destination connected.");
        setWebhookUrl("");
        setNewEvents([]);
        refreshAll();
      },
      onError: (err) => toast.error(err.message),
    })
  );

  const startOAuthMutation = useMutation(
    trpc.notifications.startOAuth.mutationOptions({
      onSuccess: ({ url }) => {
        window.location.assign(url);
      },
      onError: (err) => toast.error(err.message),
    })
  );

  const retryMutation = useMutation(
    trpc.notifications.retryDelivery.mutationOptions({
      onSuccess: () => {
        toast.success("Slack notification retried and sent.");
        refreshAll();
      },
      onError: (err) => {
        toast.error(err.message);
        refreshAll();
      },
    })
  );

  const handleConnectWebhook = (e: React.FormEvent) => {
    e.preventDefault();
    connectWebhookMutation.mutate({
      webhookUrl,
      channelName,
      teamName: teamName.trim() || undefined,
      enabledEvents: newEvents,
    });
  };

  const activeDestinationIds = new Set(
    (destinationsQuery.data ?? [])
      .filter((d) => d.status === "active")
      .map((d) => d.id)
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-lg">
          <BellIcon className="size-4" />
          Slack Notifications
        </CardTitle>
        <CardDescription>
          Connect Slack channels for opt-in meeting lifecycle alerts and
          follow-up task notifications. Transcripts are never sent to Slack.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Tabs defaultValue="destinations" className="space-y-4">
          <TabsList>
            <TabsTrigger value="destinations">Destinations</TabsTrigger>
            <TabsTrigger value="previews">Payload Previews</TabsTrigger>
            <TabsTrigger value="deliveries">Delivery Log</TabsTrigger>
          </TabsList>

          <TabsContent value="destinations" className="space-y-6">
            <form
              onSubmit={handleConnectWebhook}
              className="rounded-lg border p-4 space-y-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-medium">
                    Connect a Slack destination
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    Add an encrypted Slack Incoming Webhook URL or connect via
                    Slack OAuth.
                  </p>
                </div>
                {oauthStatusQuery.data?.oauthConfigured && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={startOAuthMutation.isPending}
                    onClick={() => startOAuthMutation.mutate()}
                  >
                    {startOAuthMutation.isPending ? (
                      <Loader2Icon className="size-4 animate-spin" />
                    ) : (
                      <SlackIcon className="size-4" />
                    )}
                    Connect with Slack OAuth
                    <ExternalLinkIcon className="size-3" />
                  </Button>
                )}
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="slack-team-name">
                    Workspace Label (optional)
                  </Label>
                  <Input
                    id="slack-team-name"
                    value={teamName}
                    onChange={(e) => setTeamName(e.target.value)}
                    placeholder="Engineering Workspace"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="slack-channel-name">
                    Destination Channel
                  </Label>
                  <Input
                    id="slack-channel-name"
                    value={channelName}
                    onChange={(e) => setChannelName(e.target.value)}
                    placeholder="#meetings"
                    required
                  />
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="slack-webhook-url">
                  Slack Incoming Webhook URL
                </Label>
                <Input
                  id="slack-webhook-url"
                  type="url"
                  value={webhookUrl}
                  onChange={(e) => setWebhookUrl(e.target.value)}
                  placeholder="https://hooks.slack.com/services/<workspace>/<channel>/<token>"
                  required
                />
              </div>

              <div className="space-y-2">
                <p className="text-xs font-medium text-muted-foreground">
                  Choose opt-in events to notify
                </p>
                <div className="grid gap-2 sm:grid-cols-2">
                  {SLACK_NOTIFICATION_EVENTS.map((eventType) => {
                    const meta = SLACK_EVENT_METADATA[eventType];
                    const id = `new-slack-${eventType}`;
                    return (
                      <label
                        key={eventType}
                        htmlFor={id}
                        className="flex items-start gap-2 rounded-md border p-2.5 text-sm cursor-pointer"
                      >
                        <Checkbox
                          id={id}
                          checked={newEvents.includes(eventType)}
                          onCheckedChange={(checked) =>
                            setNewEvents((prev) =>
                              checked === true
                                ? Array.from(new Set([...prev, eventType]))
                                : prev.filter((item) => item !== eventType)
                            )
                          }
                        />
                        <span className="leading-tight">
                          <span className="block font-medium text-xs">
                            {meta.label}
                          </span>
                          <span className="block text-xs text-muted-foreground mt-0.5">
                            {meta.description}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <Button type="submit" disabled={connectWebhookMutation.isPending}>
                {connectWebhookMutation.isPending && (
                  <Loader2Icon className="size-4 animate-spin" />
                )}
                Connect Slack Destination
              </Button>
            </form>

            <div className="space-y-3">
              <h3 className="text-sm font-medium">Configured Destinations</h3>
              {destinationsQuery.isPending ? (
                <p className="text-sm text-muted-foreground">
                  Loading Slack destinations…
                </p>
              ) : (destinationsQuery.data ?? []).length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No Slack destinations configured yet.
                </p>
              ) : (
                (destinationsQuery.data ?? []).map((dest) => (
                  <DestinationCard
                    key={dest.id}
                    destination={dest}
                    onUpdated={refreshAll}
                  />
                ))
              )}
            </div>
          </TabsContent>

          <TabsContent value="previews" className="space-y-3">
            <p className="text-xs text-muted-foreground">
              Example Slack payloads for each event type. Meeting links use your
              validated app origin and transcript content is always omitted.
            </p>
            {previewsQuery.isPending ? (
              <p className="text-sm text-muted-foreground">Loading previews…</p>
            ) : (
              (previewsQuery.data ?? []).map((preview) => {
                const meta =
                  SLACK_EVENT_METADATA[preview.sanitizedPreview.eventType];
                const sectionBlock = preview.blocks.find(
                  (b) => b.type === "section"
                );
                return (
                  <div
                    key={preview.sanitizedPreview.eventType}
                    className="rounded-lg border p-4 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span className="text-sm font-medium">{meta.label}</span>
                      <Badge variant="outline">Transcript omitted</Badge>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Fallback text: {preview.text}
                    </p>
                    <pre className="rounded-md bg-muted p-3 text-xs whitespace-pre-wrap break-words font-mono">
                      {sectionBlock && sectionBlock.type === "section"
                        ? sectionBlock.text.text
                        : preview.text}
                    </pre>
                  </div>
                );
              })
            )}
          </TabsContent>

          <TabsContent value="deliveries" className="space-y-3">
            {deliveriesQuery.isPending ? (
              <p className="text-sm text-muted-foreground">
                Loading delivery history…
              </p>
            ) : (deliveriesQuery.data ?? []).length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No Slack notifications have been dispatched yet.
              </p>
            ) : (
              (deliveriesQuery.data ?? []).map((delivery) => {
                const canRetry =
                  delivery.status === "failed" &&
                  activeDestinationIds.has(delivery.integrationId);
                return (
                  <div
                    key={delivery.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-medium">
                          {SLACK_EVENT_METADATA[delivery.eventType]?.label ??
                            delivery.eventType}
                        </span>
                        {deliveryStatusBadge(delivery.status)}
                        <span className="text-xs text-muted-foreground">
                          Attempts: {delivery.attemptCount}
                          {delivery.httpStatus
                            ? ` · HTTP ${delivery.httpStatus}`
                            : ""}
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {new Date(delivery.createdAt).toLocaleString()}
                      </p>
                      {delivery.errorMessage && (
                        <p className="text-xs text-destructive break-words">
                          {delivery.errorMessage}
                        </p>
                      )}
                    </div>
                    {canRetry && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={retryMutation.isPending}
                        onClick={() =>
                          retryMutation.mutate({ deliveryId: delivery.id })
                        }
                      >
                        {retryMutation.isPending ? (
                          <Loader2Icon className="size-4 animate-spin" />
                        ) : (
                          <RefreshCwIcon className="size-4" />
                        )}
                        Retry
                      </Button>
                    )}
                  </div>
                );
              })
            )}
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  );
};
