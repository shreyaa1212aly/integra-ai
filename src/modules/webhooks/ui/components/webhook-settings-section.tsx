"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  KeyRoundIcon,
  Loader2Icon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCwIcon,
  ShieldAlertIcon,
  Trash2Icon,
  WebhookIcon,
  XIcon,
} from "lucide-react";

import { useTRPC } from "@/trpc/client";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";

import {
  isValidHttpsWebhookUrlSyntax,
  WEBHOOK_DELIVERY_STATUSES,
  WEBHOOK_EVENT_CATALOG,
  WEBHOOK_EVENT_TYPES,
  type WebhookDeliveryStatus,
  type WebhookEventType,
} from "../../schemas";

interface SubscriptionFormState {
  id?: string;
  name: string;
  url: string;
  events: WebhookEventType[];
  includeTranscript: boolean;
}

interface SecretRevealState {
  title: string;
  description: string;
  secret: string;
  version: number;
}

const DEFAULT_SELECTED_EVENTS: WebhookEventType[] = [
  "meeting.started",
  "meeting.ended",
  "meeting.completed",
  "meeting.failed",
  "task.created",
  "task.completed",
];

function getDeliveryStatusBadgeVariant(
  status: string
): "default" | "secondary" | "destructive" | "outline" {
  switch (status) {
    case "succeeded":
      return "default";
    case "failed":
      return "destructive";
    case "retrying":
    case "delivering":
    case "pending":
      return "secondary";
    default:
      return "outline";
  }
}

function escapeCsvCell(value: unknown): string {
  const raw =
    value === null || value === undefined
      ? ""
      : value instanceof Date
        ? value.toISOString()
        : String(value);
  const neutralized = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

const EXPORT_CSV_COLUMNS = [
  "id",
  "createdAt",
  "status",
  "eventType",
  "eventId",
  "resourceType",
  "resourceId",
  "subscriptionId",
  "subscriptionName",
  "subscriptionUrl",
  "subscriptionActive",
  "subscriptionDeleted",
  "idempotencyKey",
  "attemptCount",
  "maxAttempts",
  "responseStatus",
  "requestDurationMs",
  "lastAttemptAt",
  "deliveredAt",
  "nextRetryAt",
  "errorMessage",
] as const;

function buildDeliveriesCsv(rows: ReadonlyArray<Record<string, unknown>>): string {
  const header = EXPORT_CSV_COLUMNS.map((col) => escapeCsvCell(col)).join(",");
  const lines = rows.map((row) =>
    EXPORT_CSV_COLUMNS.map((col) => escapeCsvCell(row[col])).join(",")
  );
  return [header, ...lines].join("\r\n");
}

function downloadFile(content: string, mimeType: string, filename: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export const WebhookSettingsSection = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  const [formOpen, setFormOpen] = useState(false);
  const [formState, setFormState] = useState<SubscriptionFormState>({
    name: "",
    url: "",
    events: DEFAULT_SELECTED_EVENTS,
    includeTranscript: false,
  });

  const [secretReveal, setSecretReveal] = useState<SecretRevealState | null>(
    null
  );
  const [copiedSecret, setCopiedSecret] = useState(false);

  const [rotateTargetId, setRotateTargetId] = useState<string | null>(null);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);

  const [selectedSubscriptionFilter, setSelectedSubscriptionFilter] =
    useState<string>("all");
  const [selectedStatusFilter, setSelectedStatusFilter] =
    useState<string>("all");
  const [selectedEventTypeFilter, setSelectedEventTypeFilter] =
    useState<string>("all");
  const [fromDateFilter, setFromDateFilter] = useState<string>("");
  const [toDateFilter, setToDateFilter] = useState<string>("");
  const [cursorHistory, setCursorHistory] = useState<Array<string | undefined>>(
    [undefined]
  );
  const [selectedFailedIds, setSelectedFailedIds] = useState<string[]>([]);
  const [isExporting, setIsExporting] = useState<"json" | "csv" | null>(null);

  const activeCursor = cursorHistory[cursorHistory.length - 1];
  const deliveryFilters = {
    subscriptionId:
      selectedSubscriptionFilter === "all"
        ? undefined
        : selectedSubscriptionFilter,
    status:
      selectedStatusFilter === "all"
        ? undefined
        : (selectedStatusFilter as WebhookDeliveryStatus),
    eventType:
      selectedEventTypeFilter === "all"
        ? undefined
        : (selectedEventTypeFilter as WebhookEventType),
    fromDate: fromDateFilter || undefined,
    toDate: toDateFilter || undefined,
  };

  const resetPaginationAndSelection = () => {
    setCursorHistory([undefined]);
    setSelectedFailedIds([]);
  };

  const hasActiveFilters =
    selectedSubscriptionFilter !== "all" ||
    selectedStatusFilter !== "all" ||
    selectedEventTypeFilter !== "all" ||
    fromDateFilter !== "" ||
    toDateFilter !== "";

  const clearDeliveryFilters = () => {
    setSelectedSubscriptionFilter("all");
    setSelectedStatusFilter("all");
    setSelectedEventTypeFilter("all");
    setFromDateFilter("");
    setToDateFilter("");
    resetPaginationAndSelection();
  };

  const subscriptionsQuery = useQuery(
    trpc.webhooks.listSubscriptions.queryOptions()
  );

  const deliveriesQuery = useQuery(
    trpc.webhooks.listDeliveries.queryOptions({
      ...deliveryFilters,
      cursor: activeCursor,
      limit: 25,
    })
  );

  const invalidateWebhooks = async () => {
    await Promise.all([
      queryClient.invalidateQueries(
        trpc.webhooks.listSubscriptions.queryFilter()
      ),
      queryClient.invalidateQueries(trpc.webhooks.listDeliveries.queryFilter()),
    ]);
  };

  const createMutation = useMutation(
    trpc.webhooks.createSubscription.mutationOptions({
      onSuccess: async (data) => {
        setFormOpen(false);
        setCopiedSecret(false);
        setSecretReveal({
          title: "Webhook Signing Secret",
          description:
            "Copy this secret now. For your security, it will never be displayed again.",
          secret: data.secret,
          version: data.subscription.secretVersion ?? 1,
        });
        toast.success("Webhook subscription created.");
        await invalidateWebhooks();
      },
      onError: (err) => {
        toast.error(err.message || "Failed to create webhook subscription.");
      },
    })
  );

  const updateMutation = useMutation(
    trpc.webhooks.updateSubscription.mutationOptions({
      onSuccess: async () => {
        setFormOpen(false);
        toast.success("Webhook subscription updated.");
        await invalidateWebhooks();
      },
      onError: (err) => {
        toast.error(err.message || "Failed to update webhook subscription.");
      },
    })
  );

  const toggleActiveMutation = useMutation(
    trpc.webhooks.updateSubscription.mutationOptions({
      onSuccess: async (updated) => {
        toast.success(
          updated.active
            ? "Webhook subscription enabled."
            : "Webhook subscription paused."
        );
        await invalidateWebhooks();
      },
      onError: (err) => {
        toast.error(err.message || "Failed to update subscription status.");
      },
    })
  );

  const rotateSecretMutation = useMutation(
    trpc.webhooks.rotateSecret.mutationOptions({
      onSuccess: async (data) => {
        setRotateTargetId(null);
        setCopiedSecret(false);
        setSecretReveal({
          title: "New Signing Secret Generated",
          description:
            "The previous signing secret has been revoked immediately. Update your receiver with this new secret.",
          secret: data.secret,
          version: data.version,
        });
        toast.success("Signing secret rotated.");
        await invalidateWebhooks();
      },
      onError: (err) => {
        toast.error(err.message || "Failed to rotate signing secret.");
      },
    })
  );

  const deleteMutation = useMutation(
    trpc.webhooks.deleteSubscription.mutationOptions({
      onSuccess: async () => {
        setDeleteTargetId(null);
        toast.success("Webhook subscription deleted.");
        await invalidateWebhooks();
      },
      onError: (err) => {
        toast.error(err.message || "Failed to delete webhook subscription.");
      },
    })
  );

  const retryDeliveryMutation = useMutation(
    trpc.webhooks.retryDelivery.mutationOptions({
      onSuccess: async () => {
        toast.success("Delivery retry queued.");
        await invalidateWebhooks();
      },
      onError: (err) => {
        toast.error(err.message || "Failed to retry delivery.");
      },
    })
  );

  const bulkRetryMutation = useMutation(
    trpc.webhooks.bulkRetryDeliveries.mutationOptions({
      onSuccess: async (result) => {
        setSelectedFailedIds([]);
        if (result.retriedCount > 0 && result.skippedCount === 0) {
          toast.success(
            `Queued ${result.retriedCount} failed ${
              result.retriedCount === 1 ? "delivery" : "deliveries"
            } for retry.`
          );
        } else if (result.retriedCount > 0) {
          toast.success(
            `Queued ${result.retriedCount} for retry (${result.skippedCount} skipped).`
          );
        } else {
          toast.error("No selected deliveries were eligible for retry.");
        }
        await invalidateWebhooks();
      },
      onError: (err) => {
        toast.error(err.message || "Failed to retry selected deliveries.");
      },
    })
  );

  const handleExportDeliveries = async (format: "json" | "csv") => {
    if (fromDateFilter && toDateFilter && fromDateFilter > toDateFilter) {
      toast.error("Start date must be before or equal to end date.");
      return;
    }

    setIsExporting(format);
    try {
      const rows = await queryClient.fetchQuery(
        trpc.webhooks.exportDeliveries.queryOptions({
          ...deliveryFilters,
          limit: 500,
        })
      );

      if (rows.length === 0) {
        toast.error("No deliveries match the current filters to export.");
        return;
      }

      const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
      if (format === "json") {
        downloadFile(
          JSON.stringify(rows, null, 2),
          "application/json;charset=utf-8",
          `webhook-deliveries-${timestamp}.json`
        );
      } else {
        downloadFile(
          buildDeliveriesCsv(rows as unknown as Array<Record<string, unknown>>),
          "text/csv;charset=utf-8",
          `webhook-deliveries-${timestamp}.csv`
        );
      }
      toast.success(`Exported ${rows.length} deliveries as ${format.toUpperCase()}.`);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to export deliveries."
      );
    } finally {
      setIsExporting(null);
    }
  };

  const openCreateDialog = () => {
    setFormState({
      name: "",
      url: "",
      events: DEFAULT_SELECTED_EVENTS,
      includeTranscript: false,
    });
    setFormOpen(true);
  };

  const openEditDialog = (sub: {
    id: string;
    name: string;
    url: string;
    events: string[];
    includeTranscript: boolean;
  }) => {
    const validEvents = sub.events.filter((ev): ev is WebhookEventType =>
      (WEBHOOK_EVENT_TYPES as readonly string[]).includes(ev)
    );
    setFormState({
      id: sub.id,
      name: sub.name,
      url: sub.url,
      events: validEvents.length > 0 ? validEvents : DEFAULT_SELECTED_EVENTS,
      includeTranscript: sub.includeTranscript,
    });
    setFormOpen(true);
  };

  const toggleEventSelection = (eventType: WebhookEventType, checked: boolean) => {
    setFormState((prev) => {
      const next = checked
        ? [...new Set([...prev.events, eventType])]
        : prev.events.filter((e) => e !== eventType);
      return { ...prev, events: next };
    });
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = formState.name.trim();
    const trimmedUrl = formState.url.trim();

    if (!trimmedName) {
      toast.error("Endpoint name is required.");
      return;
    }
    if (!isValidHttpsWebhookUrlSyntax(trimmedUrl)) {
      toast.error(
        "Webhook endpoint must be a valid HTTPS URL without embedded credentials."
      );
      return;
    }
    if (formState.events.length === 0) {
      toast.error("Select at least one event type.");
      return;
    }

    if (formState.id) {
      updateMutation.mutate({
        id: formState.id,
        name: trimmedName,
        url: trimmedUrl,
        events: formState.events,
        includeTranscript: formState.includeTranscript,
      });
    } else {
      createMutation.mutate({
        name: trimmedName,
        url: trimmedUrl,
        events: formState.events,
        includeTranscript: formState.includeTranscript,
      });
    }
  };

  const handleCopySecret = async () => {
    if (!secretReveal) return;
    try {
      await navigator.clipboard.writeText(secretReveal.secret);
      setCopiedSecret(true);
      toast.success("Signing secret copied to clipboard.");
    } catch {
      toast.error("Unable to copy secret. Please copy it manually.");
    }
  };

  const isSaving = createMutation.isPending || updateMutation.isPending;
  const subscriptions = subscriptionsQuery.data ?? [];
  const deliveries = deliveriesQuery.data?.items ?? [];
  const nextCursor = deliveriesQuery.data?.nextCursor ?? null;
  const hasPreviousPage = cursorHistory.length > 1;
  const pageNumber = cursorHistory.length;

  const selectableFailedDeliveries = deliveries.filter(
    (d) =>
      d.status === "failed" && !d.subscriptionDeleted && d.subscriptionActive
  );
  const allSelectableChecked =
    selectableFailedDeliveries.length > 0 &&
    selectableFailedDeliveries.every((d) => selectedFailedIds.includes(d.id));
  const selectedEligibleIds = selectedFailedIds.filter((id) =>
    selectableFailedDeliveries.some((d) => d.id === id)
  );

  const toggleSelectFailed = (id: string, checked: boolean) => {
    setSelectedFailedIds((prev) =>
      checked ? [...new Set([...prev, id])] : prev.filter((item) => item !== id)
    );
  };

  const toggleSelectAllFailed = (checked: boolean) => {
    setSelectedFailedIds(
      checked ? selectableFailedDeliveries.map((d) => d.id) : []
    );
  };

  const meetingEvents = WEBHOOK_EVENT_CATALOG.filter(
    (item) => item.category === "meeting"
  );
  const taskEvents = WEBHOOK_EVENT_CATALOG.filter(
    (item) => item.category === "task"
  );

  return (
    <>
      {/* Webhook Subscriptions Management */}
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-4">
          <div>
            <CardTitle className="flex items-center gap-2 text-lg">
              <WebhookIcon className="size-4" />
              Webhook Subscriptions
            </CardTitle>
            <CardDescription>
              Send signed HTTPS notifications for meeting lifecycle and task
              events. Transcript content is redacted unless explicitly opted in.
            </CardDescription>
          </div>
          <Button size="sm" onClick={openCreateDialog}>
            <PlusIcon className="size-4" />
            Add Endpoint
          </Button>
        </CardHeader>

        <CardContent className="space-y-4">
          {subscriptionsQuery.isPending ? (
            <div className="space-y-3">
              <Skeleton className="h-24 w-full" />
              <Skeleton className="h-24 w-full" />
            </div>
          ) : subscriptionsQuery.isError ? (
            <p className="text-sm text-destructive">
              Unable to load webhook subscriptions.
            </p>
          ) : subscriptions.length === 0 ? (
            <div className="rounded-lg border border-dashed p-6 text-center space-y-2">
              <p className="text-sm font-medium">No webhook endpoints yet</p>
              <p className="text-xs text-muted-foreground">
                Register an HTTPS endpoint to receive signed JSON payloads for
                meeting and task events.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {subscriptions.map((sub) => (
                <div
                  key={sub.id}
                  className="rounded-lg border p-4 space-y-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="text-sm font-medium">{sub.name}</p>
                        <Badge variant={sub.active ? "default" : "secondary"}>
                          {sub.active ? "Active" : "Paused"}
                        </Badge>
                        <Badge variant="outline">
                          {sub.includeTranscript
                            ? "Transcripts included"
                            : "Transcripts redacted"}
                        </Badge>
                      </div>
                      <p className="text-xs font-mono text-muted-foreground break-all">
                        {sub.url}
                      </p>
                    </div>

                    <div className="flex items-center gap-2">
                      <Switch
                        checked={sub.active}
                        onCheckedChange={(checked) =>
                          toggleActiveMutation.mutate({
                            id: sub.id,
                            active: checked,
                          })
                        }
                        disabled={toggleActiveMutation.isPending}
                        aria-label={`Toggle ${sub.name} webhook endpoint`}
                      />
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => openEditDialog(sub)}
                        aria-label={`Edit ${sub.name}`}
                      >
                        <PencilIcon className="size-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setRotateTargetId(sub.id)}
                        aria-label={`Rotate secret for ${sub.name}`}
                        title="Rotate signing secret"
                      >
                        <KeyRoundIcon className="size-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setDeleteTargetId(sub.id)}
                        aria-label={`Delete ${sub.name}`}
                      >
                        <Trash2Icon className="size-4 text-destructive" />
                      </Button>
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-1.5">
                    {sub.events.map((eventName) => (
                      <Badge
                        key={eventName}
                        variant="secondary"
                        className="font-mono text-[11px]"
                      >
                        {eventName}
                      </Badge>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground pt-1 border-t">
                    <div className="flex items-center gap-2">
                      <span>Signing secret:</span>
                      <code className="rounded bg-muted px-1.5 py-0.5 font-mono">
                        {sub.secretPrefix ?? "Unavailable"}
                      </code>
                      {sub.secretVersion !== null && (
                        <span>v{sub.secretVersion}</span>
                      )}
                    </div>
                    <div className="flex items-center gap-3">
                      <span>{sub.deliveryStats.succeeded} succeeded</span>
                      <span>{sub.deliveryStats.failed} failed</span>
                      <span>{sub.deliveryStats.pending} queued</span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Webhook Delivery Log */}
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-4">
          <div>
            <CardTitle className="text-lg">Webhook Deliveries</CardTitle>
            <CardDescription>
              Inspect delivery attempts, HTTP status metadata, and retry failed
              deliveries using the same idempotency key.
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void handleExportDeliveries("csv")}
              disabled={isExporting !== null}
            >
              {isExporting === "csv" ? (
                <Loader2Icon className="size-4 animate-spin" />
              ) : (
                <DownloadIcon className="size-4" />
              )}
              CSV
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void handleExportDeliveries("json")}
              disabled={isExporting !== null}
            >
              {isExporting === "json" ? (
                <Loader2Icon className="size-4 animate-spin" />
              ) : (
                <DownloadIcon className="size-4" />
              )}
              JSON
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => deliveriesQuery.refetch()}
              disabled={deliveriesQuery.isFetching}
            >
              <RefreshCwIcon
                className={`size-4 ${
                  deliveriesQuery.isFetching ? "animate-spin" : ""
                }`}
              />
              Refresh
            </Button>
          </div>
        </CardHeader>

        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Endpoint</Label>
              <Select
                value={selectedSubscriptionFilter}
                onValueChange={(value) => {
                  setSelectedSubscriptionFilter(value);
                  resetPaginationAndSelection();
                }}
              >
                <SelectTrigger className="w-52">
                  <SelectValue placeholder="Filter by endpoint" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All endpoints</SelectItem>
                  {subscriptions.map((sub) => (
                    <SelectItem key={sub.id} value={sub.id}>
                      {sub.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Status</Label>
              <Select
                value={selectedStatusFilter}
                onValueChange={(value) => {
                  setSelectedStatusFilter(value);
                  resetPaginationAndSelection();
                }}
              >
                <SelectTrigger className="w-40">
                  <SelectValue placeholder="Filter by status" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All statuses</SelectItem>
                  {WEBHOOK_DELIVERY_STATUSES.map((status) => (
                    <SelectItem key={status} value={status}>
                      {status}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Event type</Label>
              <Select
                value={selectedEventTypeFilter}
                onValueChange={(value) => {
                  setSelectedEventTypeFilter(value);
                  resetPaginationAndSelection();
                }}
              >
                <SelectTrigger className="w-56">
                  <SelectValue placeholder="Filter by event type" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All event types</SelectItem>
                  {WEBHOOK_EVENT_TYPES.map((eventType) => (
                    <SelectItem key={eventType} value={eventType}>
                      {eventType}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1">
              <Label
                htmlFor="delivery-from-date"
                className="text-xs text-muted-foreground"
              >
                From
              </Label>
              <Input
                id="delivery-from-date"
                type="date"
                value={fromDateFilter}
                max={toDateFilter || undefined}
                onChange={(e) => {
                  setFromDateFilter(e.target.value);
                  resetPaginationAndSelection();
                }}
                className="w-40"
              />
            </div>

            <div className="space-y-1">
              <Label
                htmlFor="delivery-to-date"
                className="text-xs text-muted-foreground"
              >
                To
              </Label>
              <Input
                id="delivery-to-date"
                type="date"
                value={toDateFilter}
                min={fromDateFilter || undefined}
                onChange={(e) => {
                  setToDateFilter(e.target.value);
                  resetPaginationAndSelection();
                }}
                className="w-40"
              />
            </div>

            {hasActiveFilters && (
              <Button
                variant="ghost"
                size="sm"
                onClick={clearDeliveryFilters}
                className="h-9"
              >
                <XIcon className="size-4" />
                Clear
              </Button>
            )}
          </div>

          {selectableFailedDeliveries.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/30 px-3 py-2">
              <div className="flex items-center gap-2">
                <Checkbox
                  id="select-all-failed-deliveries"
                  checked={allSelectableChecked}
                  onCheckedChange={(checked) =>
                    toggleSelectAllFailed(checked === true)
                  }
                />
                <Label
                  htmlFor="select-all-failed-deliveries"
                  className="text-xs font-medium cursor-pointer"
                >
                  Select all failed on this page (
                  {selectableFailedDeliveries.length})
                </Label>
              </div>
              <Button
                size="sm"
                variant="outline"
                disabled={
                  selectedEligibleIds.length === 0 ||
                  bulkRetryMutation.isPending
                }
                onClick={() =>
                  bulkRetryMutation.mutate({ ids: selectedEligibleIds })
                }
              >
                {bulkRetryMutation.isPending ? (
                  <Loader2Icon className="size-3.5 animate-spin" />
                ) : (
                  <RotateCwIcon className="size-3.5" />
                )}
                Retry selected ({selectedEligibleIds.length})
              </Button>
            </div>
          )}

          {deliveriesQuery.isPending ? (
            <div className="space-y-2">
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
            </div>
          ) : deliveriesQuery.isError ? (
            <p className="text-sm text-destructive">
              Unable to load webhook deliveries.
            </p>
          ) : deliveries.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No webhook deliveries recorded for the current filter.
            </p>
          ) : (
            <div className="space-y-2.5">
              {deliveries.map((delivery) => {
                const canRetry =
                  (delivery.status === "failed" ||
                    delivery.status === "cancelled") &&
                  !delivery.subscriptionDeleted &&
                  delivery.subscriptionActive;
                const canBulkSelect =
                  delivery.status === "failed" &&
                  !delivery.subscriptionDeleted &&
                  delivery.subscriptionActive;

                return (
                  <div
                    key={delivery.id}
                    className="rounded-lg border p-3 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 flex-wrap">
                        {canBulkSelect && (
                          <Checkbox
                            checked={selectedFailedIds.includes(delivery.id)}
                            onCheckedChange={(checked) =>
                              toggleSelectFailed(delivery.id, checked === true)
                            }
                            aria-label={`Select failed delivery ${delivery.id}`}
                          />
                        )}
                        <Badge
                          variant={getDeliveryStatusBadgeVariant(
                            delivery.status
                          )}
                        >
                          {delivery.status}
                        </Badge>
                        <span className="font-mono text-xs font-medium">
                          {delivery.eventType}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          → {delivery.subscriptionName}
                          {delivery.subscriptionDeleted ? " (deleted)" : ""}
                        </span>
                      </div>

                      <div className="flex items-center gap-2">
                        {delivery.responseStatus !== null && (
                          <Badge variant="outline" className="font-mono text-xs">
                            HTTP {delivery.responseStatus}
                          </Badge>
                        )}
                        <span className="text-xs text-muted-foreground">
                          Attempt {delivery.attemptCount}/{delivery.maxAttempts}
                        </span>
                        {canRetry && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              retryDeliveryMutation.mutate({ id: delivery.id })
                            }
                            disabled={
                              retryDeliveryMutation.isPending ||
                              bulkRetryMutation.isPending
                            }
                          >
                            <RotateCwIcon className="size-3.5" />
                            Retry
                          </Button>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                      <span className="font-mono truncate max-w-xs" title={delivery.idempotencyKey}>
                        Key: {delivery.idempotencyKey}
                      </span>
                      {delivery.requestDurationMs !== null && (
                        <span>{delivery.requestDurationMs} ms</span>
                      )}
                      <span>
                        Created {new Date(delivery.createdAt).toLocaleString()}
                      </span>
                      {delivery.nextRetryAt && delivery.status === "retrying" && (
                        <span>
                          Next retry{" "}
                          {new Date(delivery.nextRetryAt).toLocaleTimeString()}
                        </span>
                      )}
                    </div>

                    {(delivery.errorMessage || delivery.responseBodyPreview) && (
                      <div className="rounded bg-muted/60 px-2.5 py-1.5 text-xs font-mono text-muted-foreground break-words">
                        {delivery.errorMessage && (
                          <p className="text-destructive">
                            {delivery.errorMessage}
                          </p>
                        )}
                        {delivery.responseBodyPreview && (
                          <p>{delivery.responseBodyPreview}</p>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}

              {(hasPreviousPage || nextCursor !== null) && (
                <div className="flex items-center justify-between pt-2 border-t">
                  <span className="text-xs text-muted-foreground">
                    Page {pageNumber}
                  </span>
                  <div className="flex items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!hasPreviousPage || deliveriesQuery.isFetching}
                      onClick={() => {
                        setCursorHistory((prev) =>
                          prev.length > 1 ? prev.slice(0, -1) : prev
                        );
                        setSelectedFailedIds([]);
                      }}
                    >
                      <ChevronLeftIcon className="size-4" />
                      Previous
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={
                        nextCursor === null || deliveriesQuery.isFetching
                      }
                      onClick={() => {
                        if (nextCursor) {
                          setCursorHistory((prev) => [...prev, nextCursor]);
                          setSelectedFailedIds([]);
                        }
                      }}
                    >
                      Next
                      <ChevronRightIcon className="size-4" />
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Create / Edit Subscription Dialog */}
      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <DialogContent className="sm:max-w-xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {formState.id
                ? "Edit Webhook Endpoint"
                : "Register Webhook Endpoint"}
            </DialogTitle>
            <DialogDescription>
              Configure an HTTPS endpoint and select the meeting or task events
              to deliver.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleFormSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="webhook-name">Endpoint Name</Label>
              <Input
                id="webhook-name"
                value={formState.name}
                onChange={(e) =>
                  setFormState((prev) => ({ ...prev, name: e.target.value }))
                }
                placeholder="e.g., CRM Sync"
                maxLength={100}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="webhook-url">HTTPS Endpoint URL</Label>
              <Input
                id="webhook-url"
                type="url"
                value={formState.url}
                onChange={(e) =>
                  setFormState((prev) => ({ ...prev, url: e.target.value }))
                }
                placeholder="https://example.com/webhooks/integra"
              />
              <p className="text-xs text-muted-foreground">
                Must use HTTPS and resolve to a public IP address. Private,
                loopback, and metadata addresses are blocked.
              </p>
            </div>

            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <Label>Subscribed Events</Label>
                <div className="flex gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      setFormState((prev) => ({
                        ...prev,
                        events: [...WEBHOOK_EVENT_TYPES],
                      }))
                    }
                  >
                    Select all
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      setFormState((prev) => ({ ...prev, events: [] }))
                    }
                  >
                    Clear
                  </Button>
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-2 rounded-lg border p-3">
                <div className="space-y-2">
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    Meeting Lifecycle
                  </p>
                  {meetingEvents.map((ev) => (
                    <div key={ev.type} className="flex items-start gap-2">
                      <Checkbox
                        id={`event-${ev.type}`}
                        checked={formState.events.includes(ev.type)}
                        onCheckedChange={(checked) =>
                          toggleEventSelection(ev.type, checked === true)
                        }
                      />
                      <Label
                        htmlFor={`event-${ev.type}`}
                        className="text-xs font-normal leading-tight cursor-pointer"
                      >
                        <span className="font-mono block">{ev.type}</span>
                        <span className="text-muted-foreground">
                          {ev.label}
                        </span>
                      </Label>
                    </div>
                  ))}
                </div>

                <div className="space-y-2">
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    Task Lifecycle
                  </p>
                  {taskEvents.map((ev) => (
                    <div key={ev.type} className="flex items-start gap-2">
                      <Checkbox
                        id={`event-${ev.type}`}
                        checked={formState.events.includes(ev.type)}
                        onCheckedChange={(checked) =>
                          toggleEventSelection(ev.type, checked === true)
                        }
                      />
                      <Label
                        htmlFor={`event-${ev.type}`}
                        className="text-xs font-normal leading-tight cursor-pointer"
                      >
                        <span className="font-mono block">{ev.type}</span>
                        <span className="text-muted-foreground">
                          {ev.label}
                        </span>
                      </Label>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="flex items-start gap-2 rounded-lg border p-3 bg-muted/30">
              <Checkbox
                id="webhook-include-transcript"
                checked={formState.includeTranscript}
                onCheckedChange={(checked) =>
                  setFormState((prev) => ({
                    ...prev,
                    includeTranscript: checked === true,
                  }))
                }
              />
              <Label
                htmlFor="webhook-include-transcript"
                className="text-xs font-normal leading-relaxed cursor-pointer"
              >
                <span className="font-medium block">
                  Include transcript content &amp; URLs in webhook payloads
                </span>
                <span className="text-muted-foreground">
                  Disabled by default so verbatim transcript content is redacted
                  unless explicitly subscribed.
                </span>
              </Label>
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setFormOpen(false)}
                disabled={isSaving}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={isSaving}>
                {isSaving && <Loader2Icon className="size-4 animate-spin" />}
                {formState.id ? "Save Changes" : "Create Endpoint"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* One-time Signing Secret Reveal Dialog */}
      <Dialog
        open={secretReveal !== null}
        onOpenChange={(open) => {
          if (!open) setSecretReveal(null);
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ShieldAlertIcon className="size-5 text-amber-500" />
              {secretReveal?.title}
            </DialogTitle>
            <DialogDescription>{secretReveal?.description}</DialogDescription>
          </DialogHeader>

          {secretReveal && (
            <div className="space-y-3">
              <div className="flex items-center gap-2">
                <Input
                  readOnly
                  value={secretReveal.secret}
                  className="font-mono text-xs"
                  aria-label="Webhook signing secret"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleCopySecret}
                >
                  {copiedSecret ? (
                    <CheckIcon className="size-4" />
                  ) : (
                    <CopyIcon className="size-4" />
                  )}
                  {copiedSecret ? "Copied" : "Copy"}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                Verify deliveries using{" "}
                <code className="font-mono">X-Integra-Signature</code> (
                <code className="font-mono">t=&lt;ts&gt;,v1=&lt;hmac&gt;</code>)
                computed over <code className="font-mono">ts.rawBody</code> with
                HMAC-SHA256, and deduplicate using{" "}
                <code className="font-mono">X-Integra-Delivery</code>.
              </p>
            </div>
          )}

          <DialogFooter>
            <Button onClick={() => setSecretReveal(null)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Rotate Secret Confirmation */}
      <AlertDialog
        open={rotateTargetId !== null}
        onOpenChange={(open) => {
          if (!open) setRotateTargetId(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Rotate signing secret?</AlertDialogTitle>
            <AlertDialogDescription>
              Rotating immediately revokes the current secret and cancels any
              queued retries signed with it. Future events will be signed with
              the new secret.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={rotateSecretMutation.isPending}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (rotateTargetId) {
                  rotateSecretMutation.mutate({ id: rotateTargetId });
                }
              }}
              disabled={rotateSecretMutation.isPending}
            >
              {rotateSecretMutation.isPending && (
                <Loader2Icon className="size-4 animate-spin" />
              )}
              Rotate Secret
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Delete Subscription Confirmation */}
      <AlertDialog
        open={deleteTargetId !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTargetId(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete webhook endpoint?</AlertDialogTitle>
            <AlertDialogDescription>
              Deleting this subscription immediately revokes its signing secret
              and stops all future and queued webhook deliveries.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteMutation.isPending}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deleteTargetId) {
                  deleteMutation.mutate({ id: deleteTargetId });
                }
              }}
              disabled={deleteMutation.isPending}
            >
              {deleteMutation.isPending && (
                <Loader2Icon className="size-4 animate-spin" />
              )}
              Delete Endpoint
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};
