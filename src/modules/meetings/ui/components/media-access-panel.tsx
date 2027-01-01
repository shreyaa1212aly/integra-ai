"use client";

import { formatDistanceToNow } from "date-fns";
import {
  DownloadIcon,
  HistoryIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { toast } from "sonner";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useTRPC } from "@/trpc/client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

interface MediaAccessPanelProps {
  meetingId: string;
  onPolicyUpdated?: () => void;
}

const TTL_OPTIONS = [
  { value: "60", label: "1 minute" },
  { value: "300", label: "5 minutes" },
  { value: "900", label: "15 minutes" },
  { value: "3600", label: "60 minutes" },
] as const;

export function triggerSignedDownload(url: string) {
  const link = document.createElement("a");
  link.href = url;
  link.rel = "noopener noreferrer";
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

export const MediaAccessPanel = ({
  meetingId,
  onPolicyUpdated,
}: MediaAccessPanelProps) => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  const policyQuery = useQuery(
    trpc.meetings.getMediaPolicy.queryOptions({ meetingId })
  );

  const logsQuery = useQuery(
    trpc.meetings.getMediaAccessLogs.queryOptions({ meetingId })
  );

  const invalidateMediaState = async () => {
    await Promise.all([
      queryClient.invalidateQueries(
        trpc.meetings.getMediaPolicy.queryOptions({ meetingId })
      ),
      queryClient.invalidateQueries(
        trpc.meetings.getOne.queryOptions({ id: meetingId })
      ),
      queryClient.invalidateQueries(
        trpc.meetings.getTranscript.queryOptions({ id: meetingId })
      ),
      queryClient.invalidateQueries(
        trpc.meetings.getMediaAccessLogs.queryOptions({ meetingId })
      ),
    ]);
  };

  const updatePolicy = useMutation(
    trpc.meetings.updateMediaPolicy.mutationOptions({
      onSuccess: async () => {
        onPolicyUpdated?.();
        await invalidateMediaState();
        toast.success("Media access policy updated. Previous links are now invalid.");
      },
      onError: (error) => {
        toast.error(error.message);
      },
    })
  );

  const requestDownload = useMutation(
    trpc.meetings.requestMediaAccess.mutationOptions({
      onSuccess: async (result) => {
        triggerSignedDownload(result.url);
        await queryClient.invalidateQueries(
          trpc.meetings.getMediaAccessLogs.queryOptions({ meetingId })
        );
      },
      onError: async (error) => {
        toast.error(error.message);
        await queryClient.invalidateQueries(
          trpc.meetings.getMediaAccessLogs.queryOptions({ meetingId })
        );
      },
    })
  );

  const policy = policyQuery.data;
  const isRevoked = Boolean(policy?.revokedAt);

  return (
    <div className="bg-white rounded-lg border px-4 py-5 flex flex-col gap-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-y-1">
          <div className="flex items-center gap-x-2">
            {isRevoked ? (
              <ShieldAlertIcon className="size-4 text-destructive" aria-hidden="true" />
            ) : (
              <ShieldCheckIcon className="size-4 text-emerald-600" aria-hidden="true" />
            )}
            <h3 className="text-base font-medium">Recording &amp; Transcript Access Policy</h3>
          </div>
          <p className="text-sm text-muted-foreground">
            Downloads use short-lived, authenticated proxy links. Any policy change invalidates previously issued links.
          </p>
        </div>

        {policy && (
          <div className="flex items-center gap-x-2">
            <Badge variant={isRevoked ? "destructive" : "secondary"}>
              {isRevoked ? "Access revoked" : "Active"}
            </Badge>
            <Badge variant="outline">Policy v{policy.policyVersion}</Badge>
          </div>
        )}
      </div>

      {policyQuery.isPending && (
        <p className="text-sm text-muted-foreground">Loading access policy…</p>
      )}

      {policyQuery.isError && (
        <p className="text-sm text-destructive" role="alert">
          Unable to load media access policy.
        </p>
      )}

      {policy && (
        <div className="grid gap-4 rounded-md border p-4 md:grid-cols-2">
          <div className="flex items-center justify-between gap-3">
            <div className="space-y-0.5">
              <Label htmlFor={`allow-recording-${meetingId}`}>
                Allow recording access
              </Label>
              <p className="text-xs text-muted-foreground">
                {policy.hasRecording
                  ? "Allow authenticated playback and downloads."
                  : "No recording is stored for this meeting."}
              </p>
            </div>
            <Switch
              id={`allow-recording-${meetingId}`}
              checked={policy.allowRecording}
              disabled={updatePolicy.isPending}
              onCheckedChange={(checked) =>
                updatePolicy.mutate({
                  meetingId,
                  allowRecording: checked,
                })
              }
            />
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="space-y-0.5">
              <Label htmlFor={`allow-transcript-${meetingId}`}>
                Allow transcript access
              </Label>
              <p className="text-xs text-muted-foreground">
                {policy.hasTranscript
                  ? "Allow transcript viewing, Ask AI context, and downloads."
                  : "No transcript is stored for this meeting."}
              </p>
            </div>
            <Switch
              id={`allow-transcript-${meetingId}`}
              checked={policy.allowTranscript}
              disabled={updatePolicy.isPending}
              onCheckedChange={(checked) =>
                updatePolicy.mutate({
                  meetingId,
                  allowTranscript: checked,
                })
              }
            />
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="space-y-0.5">
              <Label htmlFor={`ttl-select-${meetingId}`}>
                Signed link expiry
              </Label>
              <p className="text-xs text-muted-foreground">
                Maximum lifetime for newly issued download links.
              </p>
            </div>
            <Select
              value={String(policy.ttlSeconds)}
              disabled={updatePolicy.isPending}
              onValueChange={(value) =>
                updatePolicy.mutate({
                  meetingId,
                  ttlSeconds: Number(value),
                })
              }
            >
              <SelectTrigger
                id={`ttl-select-${meetingId}`}
                aria-label="Signed link expiry"
                className="w-[140px]"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TTL_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!policy.hasRecording || isRevoked || !policy.allowRecording || requestDownload.isPending}
              onClick={() =>
                requestDownload.mutate({
                  meetingId,
                  asset: "recording",
                  download: true,
                })
              }
            >
              <DownloadIcon className="size-4" aria-hidden="true" />
              Download Recording
            </Button>

            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!policy.hasTranscript || isRevoked || !policy.allowTranscript || requestDownload.isPending}
              onClick={() =>
                requestDownload.mutate({
                  meetingId,
                  asset: "transcript",
                  download: true,
                })
              }
            >
              <DownloadIcon className="size-4" aria-hidden="true" />
              Download Transcript
            </Button>

            <Button
              type="button"
              variant={isRevoked ? "default" : "destructive"}
              size="sm"
              disabled={updatePolicy.isPending}
              onClick={() =>
                updatePolicy.mutate({
                  meetingId,
                  revoked: !isRevoked,
                })
              }
            >
              {isRevoked ? "Restore Access" : "Revoke Active Links"}
            </Button>
          </div>
        </div>
      )}

      <div className="flex flex-col gap-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-x-2">
            <HistoryIcon className="size-4 text-muted-foreground" aria-hidden="true" />
            <h4 className="text-sm font-medium">Recent Access Audit Log</h4>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void logsQuery.refetch()}
            disabled={logsQuery.isRefetching}
          >
            <RefreshCwIcon className="size-4" aria-hidden="true" />
            Refresh
          </Button>
        </div>

        {logsQuery.isPending ? (
          <p className="text-sm text-muted-foreground">Loading audit logs…</p>
        ) : logsQuery.isError ? (
          <p className="text-sm text-destructive" role="alert">
            Unable to load audit logs.
          </p>
        ) : !logsQuery.data || logsQuery.data.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No recording or transcript access events recorded yet.
          </p>
        ) : (
          <div className="rounded-md border overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Asset</TableHead>
                  <TableHead>Action</TableHead>
                  <TableHead>Outcome</TableHead>
                  <TableHead>Details</TableHead>
                  <TableHead>Policy</TableHead>
                  <TableHead>When</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {logsQuery.data.map((entry) => (
                  <TableRow key={entry.id}>
                    <TableCell className="capitalize">{entry.assetType}</TableCell>
                    <TableCell>{entry.action}</TableCell>
                    <TableCell>
                      <Badge
                        variant={
                          entry.outcome === "allowed" ? "secondary" : "destructive"
                        }
                      >
                        {entry.outcome}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      {entry.denialReason ?? "authorized"}
                    </TableCell>
                    <TableCell>
                      {entry.policyVersion ? `v${entry.policyVersion}` : "—"}
                    </TableCell>
                    <TableCell className="text-muted-foreground whitespace-nowrap">
                      {formatDistanceToNow(new Date(entry.createdAt), {
                        addSuffix: true,
                      })}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
    </div>
  );
};
