"use client";

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertTriangleIcon,
  DownloadIcon,
  Loader2Icon,
  RefreshCwIcon,
  ShieldAlertIcon,
} from "lucide-react";

import { useTRPC } from "@/trpc/client";
import { ResponsiveDialog } from "@/components/responsive-dialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { DeletionRequestStatus, DeletionScope } from "../../types";
import { triggerExportDownload } from "../../utils/download-export";

interface DeletionRequestSummary {
  id: string;
  scope: DeletionScope;
  status: DeletionRequestStatus;
  lastError: string | null;
}

interface MeetingDeletionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  meetingId: string;
  meetingName: string;
  legalHold: boolean;
  legalHoldReason: string | null;
  hasTranscript: boolean;
  hasRecording: boolean;
  onDeletedMeeting: () => void;
}

export const MeetingDeletionDialog = ({
  open,
  onOpenChange,
  meetingId,
  meetingName,
  legalHold,
  legalHoldReason,
  hasTranscript,
  hasRecording,
  onDeletedMeeting,
}: MeetingDeletionDialogProps) => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  const [scope, setScope] = useState<DeletionScope>("meeting");
  const [reason, setReason] = useState("");
  const [executeImmediately, setExecuteImmediately] = useState(true);
  const [confirmPermanentDelete, setConfirmPermanentDelete] = useState(false);
  const [latestRequest, setLatestRequest] =
    useState<DeletionRequestSummary | null>(null);

  useEffect(() => {
    setScope("meeting");
    setReason("");
    setExecuteImmediately(true);
    setConfirmPermanentDelete(false);
    setLatestRequest(null);
  }, [open, meetingId]);

  const policyQuery = useQuery(trpc.retention.getPolicy.queryOptions());
  const exportsQuery = useQuery(
    trpc.retention.listExports.queryOptions({ meetingId })
  );

  const hasCompletedExport = Boolean(
    exportsQuery.data?.some((exp) => exp.status === "completed")
  );
  const exportRequired =
    Boolean(policyQuery.data?.requireExportBeforeDelete) &&
    (scope === "meeting" || scope === "assets") &&
    !hasCompletedExport;

  const invalidateAll = async () => {
    await Promise.all([
      queryClient.invalidateQueries(
        trpc.meetings.getOne.queryOptions({ id: meetingId })
      ),
      queryClient.invalidateQueries(trpc.meetings.getMany.pathFilter()),
      queryClient.invalidateQueries(trpc.dashboard.getOverview.queryOptions()),
      queryClient.invalidateQueries(
        trpc.retention.listDeletionRequests.queryOptions({})
      ),
      queryClient.invalidateQueries(trpc.retention.listExports.queryOptions({})),
      queryClient.invalidateQueries(
        trpc.retention.listExports.queryOptions({ meetingId })
      ),
      queryClient.invalidateQueries(
        trpc.retention.listAuditLogs.queryOptions({})
      ),
    ]);
  };

  const exportMeeting = useMutation(
    trpc.retention.requestExport.mutationOptions({
      onSuccess: async (res) => {
        if (
          res.request.status === "completed" &&
          res.content &&
          res.filename &&
          res.mimeType
        ) {
          triggerExportDownload(res.content, res.filename, res.mimeType);
          toast.success("Meeting export downloaded.");
        } else {
          toast.error(
            res.request.errorMessage || "Export failed. Check export status."
          );
        }
        await invalidateAll();
      },
      onError: (error) => {
        toast.error(error.message);
      },
    })
  );

  const requestDeletion = useMutation(
    trpc.retention.requestDeletion.mutationOptions({
      onSuccess: async (req) => {
        setLatestRequest(req);
        await invalidateAll();

        if (req.status === "completed") {
          toast.success(
            req.scope === "meeting"
              ? "Meeting and all Stream assets deleted."
              : "Selected assets purged across Stream and database."
          );
          onOpenChange(false);
          if (req.scope === "meeting") {
            onDeletedMeeting();
          }
          return;
        }

        if (req.status === "pending") {
          toast.success("Deletion request queued.");
          onOpenChange(false);
          return;
        }

        toast.error(
          req.lastError ||
            "Deletion encountered a provider failure. Retry or cancel below."
        );
      },
      onError: (error) => {
        toast.error(error.message);
      },
    })
  );

  const retryDeletion = useMutation(
    trpc.retention.retryDeletion.mutationOptions({
      onSuccess: async (req) => {
        setLatestRequest(req);
        await invalidateAll();
        if (req.status === "completed") {
          toast.success("Deletion retry succeeded.");
          onOpenChange(false);
          if (req.scope === "meeting") {
            onDeletedMeeting();
          }
        } else {
          toast.error(req.lastError || `Deletion ended with ${req.status}.`);
        }
      },
      onError: (error) => {
        toast.error(error.message);
      },
    })
  );

  const cancelDeletion = useMutation(
    trpc.retention.cancelDeletion.mutationOptions({
      onSuccess: async (req) => {
        setLatestRequest(req);
        toast.success("Deletion request cancelled.");
        await invalidateAll();
      },
      onError: (error) => {
        toast.error(error.message);
      },
    })
  );

  const handleSubmit = () => {
    requestDeletion.mutate({
      meetingId,
      scope,
      reason: reason.trim() || undefined,
      executeImmediately,
      confirmPermanentDelete:
        scope === "meeting" ? confirmPermanentDelete : undefined,
    });
  };

  const canSubmit =
    !legalHold &&
    !exportRequired &&
    (scope !== "meeting" || confirmPermanentDelete) &&
    !requestDeletion.isPending;

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Manage Deletion: ${meetingName}`}
      description="Remove or redact Stream recordings, transcripts, and database records with an auditable trail."
    >
      <div className="space-y-4">
        {legalHold && (
          <Alert variant="destructive">
            <ShieldAlertIcon className="size-4" />
            <AlertTitle>Legal hold active</AlertTitle>
            <AlertDescription>
              This meeting cannot be redacted or deleted while legal hold is
              enabled{legalHoldReason ? `: ${legalHoldReason}` : "."}
            </AlertDescription>
          </Alert>
        )}

        <div className="space-y-2">
          <Label htmlFor="deletion-scope">Deletion scope</Label>
          <Select
            value={scope}
            onValueChange={(value) => {
              const nextScope = value as DeletionScope;
              setScope(nextScope);
              if (nextScope !== "meeting") {
                setConfirmPermanentDelete(false);
              }
            }}
          >
            <SelectTrigger id="deletion-scope">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="transcript" disabled={!hasTranscript}>
                Redact transcript only
              </SelectItem>
              <SelectItem value="recording" disabled={!hasRecording}>
                Delete recording only
              </SelectItem>
              <SelectItem value="assets">
                Redact all assets (transcript, recording, summary, chat)
              </SelectItem>
              <SelectItem value="meeting">
                Permanently delete meeting &amp; all Stream/DB data
              </SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="rounded-lg border p-3 space-y-2">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="text-sm">
              <p className="font-medium">Export before deleting</p>
              <p className="text-xs text-muted-foreground">
                {exportRequired
                  ? "Required by your retention policy before deleting."
                  : "Recommended: download a local copy of summary, decisions, tasks, and transcript."}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={exportMeeting.isPending}
                onClick={() =>
                  exportMeeting.mutate({ meetingId, format: "json" })
                }
              >
                <DownloadIcon className="size-3.5" />
                JSON
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={exportMeeting.isPending}
                onClick={() =>
                  exportMeeting.mutate({ meetingId, format: "markdown" })
                }
              >
                <DownloadIcon className="size-3.5" />
                Markdown
              </Button>
            </div>
          </div>
          {hasCompletedExport && (
            <Badge variant="secondary">Completed export recorded</Badge>
          )}
        </div>

        <div className="space-y-2">
          <Label htmlFor="deletion-reason">Audit reason (optional)</Label>
          <Textarea
            id="deletion-reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="e.g., Customer data removal request"
            rows={2}
          />
        </div>

        <div className="flex items-center space-x-2">
          <Checkbox
            id="execute-immediately"
            checked={executeImmediately}
            onCheckedChange={(checked) => setExecuteImmediately(checked === true)}
          />
          <Label
            htmlFor="execute-immediately"
            className="text-sm font-normal cursor-pointer"
          >
            Execute immediately (uncheck to queue in background and allow
            cancellation)
          </Label>
        </div>

        {scope === "meeting" && (
          <Alert>
            <AlertTriangleIcon className="size-4" />
            <AlertTitle>Irreversible action</AlertTitle>
            <AlertDescription className="space-y-2">
              <p>
                Deleting the meeting permanently removes Stream call, recording,
                transcript, and chat data along with the database record.
                Point-in-time database backups retain historical snapshots until
                backup expiry.
              </p>
              <div className="flex items-center space-x-2 pt-1">
                <Checkbox
                  id="confirm-permanent-delete"
                  checked={confirmPermanentDelete}
                  onCheckedChange={(checked) =>
                    setConfirmPermanentDelete(checked === true)
                  }
                />
                <Label
                  htmlFor="confirm-permanent-delete"
                  className="text-xs font-medium cursor-pointer"
                >
                  I understand this permanent deletion cannot be undone.
                </Label>
              </div>
            </AlertDescription>
          </Alert>
        )}

        {latestRequest &&
          (latestRequest.status === "partial_failure" ||
            latestRequest.status === "failed") && (
            <Alert variant="destructive">
              <AlertTriangleIcon className="size-4" />
              <AlertTitle>
                Deletion {latestRequest.status.replace("_", " ")}
              </AlertTitle>
              <AlertDescription className="space-y-2">
                <p>{latestRequest.lastError}</p>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={retryDeletion.isPending}
                    onClick={() =>
                      retryDeletion.mutate({ id: latestRequest.id })
                    }
                  >
                    <RefreshCwIcon className="size-3.5" />
                    Retry failed steps
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={cancelDeletion.isPending}
                    onClick={() =>
                      cancelDeletion.mutate({ id: latestRequest.id })
                    }
                  >
                    Cancel request
                  </Button>
                </div>
              </AlertDescription>
            </Alert>
          )}

        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
          >
            Close
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={!canSubmit}
            onClick={handleSubmit}
          >
            {requestDeletion.isPending && (
              <Loader2Icon className="size-4 animate-spin" />
            )}
            {executeImmediately ? "Confirm & Execute" : "Queue Deletion"}
          </Button>
        </div>
      </div>
    </ResponsiveDialog>
  );
};
