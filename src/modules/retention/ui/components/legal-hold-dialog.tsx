"use client";

import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2Icon, ShieldCheckIcon } from "lucide-react";

import { useTRPC } from "@/trpc/client";
import { ResponsiveDialog } from "@/components/responsive-dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

interface LegalHoldDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  meetingId: string;
  meetingName: string;
  currentLegalHold: boolean;
  currentReason: string | null;
}

export const LegalHoldDialog = ({
  open,
  onOpenChange,
  meetingId,
  meetingName,
  currentLegalHold,
  currentReason,
}: LegalHoldDialogProps) => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [reason, setReason] = useState(currentReason ?? "");

  useEffect(() => {
    if (open) {
      setReason(currentReason ?? "");
    }
  }, [open, currentReason]);

  const setLegalHold = useMutation(
    trpc.retention.setLegalHold.mutationOptions({
      onSuccess: async (updated) => {
        toast.success(
          updated.legalHold
            ? "Legal hold enabled. Meeting is protected from deletion."
            : "Legal hold released."
        );
        await Promise.all([
          queryClient.invalidateQueries(
            trpc.meetings.getOne.queryOptions({ id: meetingId })
          ),
          queryClient.invalidateQueries(
            trpc.retention.previewRetentionSweep.queryOptions()
          ),
          queryClient.invalidateQueries(
            trpc.retention.listAuditLogs.queryOptions({})
          ),
        ]);
        onOpenChange(false);
      },
      onError: (error) => {
        toast.error(error.message);
      },
    })
  );

  const nextLegalHold = !currentLegalHold;

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title={
        nextLegalHold
          ? `Place Legal Hold: ${meetingName}`
          : `Release Legal Hold: ${meetingName}`
      }
      description={
        nextLegalHold
          ? "Meetings under legal hold cannot be manually deleted or purged by automated retention sweeps."
          : "Releasing legal hold allows retention policies and manual deletion to apply again."
      }
    >
      <div className="space-y-4">
        {nextLegalHold && (
          <div className="space-y-2">
            <Label htmlFor="legal-hold-reason">
              Hold reason (recommended)
            </Label>
            <Textarea
              id="legal-hold-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g., Ongoing compliance audit"
              rows={3}
            />
          </div>
        )}

        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant={nextLegalHold ? "default" : "destructive"}
            disabled={setLegalHold.isPending}
            onClick={() =>
              setLegalHold.mutate({
                meetingId,
                legalHold: nextLegalHold,
                reason: nextLegalHold ? reason.trim() || null : null,
              })
            }
          >
            {setLegalHold.isPending ? (
              <Loader2Icon className="size-4 animate-spin" />
            ) : (
              <ShieldCheckIcon className="size-4" />
            )}
            {nextLegalHold ? "Enable Legal Hold" : "Release Legal Hold"}
          </Button>
        </div>
      </div>
    </ResponsiveDialog>
  );
};
