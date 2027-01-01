"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2Icon, ShieldAlertIcon } from "lucide-react";

import { useTRPC } from "@/trpc/client";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";

import type {
  RiskCategory,
  RiskSeverity,
} from "@/modules/meetings/server/risk-detection";

const CATEGORY_OPTIONS: { value: RiskCategory; label: string }[] = [
  { value: "blocker", label: "Unresolved blockers" },
  { value: "delivery_risk", label: "Delivery risks" },
  { value: "owner_gap", label: "Owner gaps" },
  { value: "repeated_concern", label: "Repeated concerns" },
];

const SEVERITY_OPTIONS: { value: RiskSeverity; label: string }[] = [
  { value: "low", label: "Low and above" },
  { value: "medium", label: "Medium and above" },
  { value: "high", label: "High and above" },
  { value: "critical", label: "Critical only" },
];

const CONFIDENCE_OPTIONS = [
  { value: "0.5", label: "50% or higher" },
  { value: "0.6", label: "60% or higher (Recommended)" },
  { value: "0.7", label: "70% or higher" },
  { value: "0.8", label: "80% or higher" },
  { value: "0.9", label: "90% or higher" },
];

export const RiskAlertPreferencesCard = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const prefsQuery = useQuery(
    trpc.meetings.getRiskAlertPreferences.queryOptions()
  );

  const [enabled, setEnabled] = useState(true);
  const [inAppEnabled, setInAppEnabled] = useState(true);
  const [minSeverity, setMinSeverity] = useState<RiskSeverity>("high");
  const [minConfidence, setMinConfidence] = useState("0.6");
  const [categories, setCategories] = useState<RiskCategory[]>([
    "blocker",
    "delivery_risk",
    "owner_gap",
    "repeated_concern",
  ]);
  const [digestOnly, setDigestOnly] = useState(false);

  useEffect(() => {
    if (!prefsQuery.data) return;
    setEnabled(prefsQuery.data.enabled);
    setInAppEnabled(prefsQuery.data.inAppEnabled);
    setMinSeverity(prefsQuery.data.minSeverity);
    setMinConfidence(String(prefsQuery.data.minConfidence));
    setCategories(prefsQuery.data.categories);
    setDigestOnly(prefsQuery.data.digestOnly);
  }, [prefsQuery.data]);

  const updatePrefs = useMutation(
    trpc.meetings.updateRiskAlertPreferences.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries(
          trpc.meetings.getRiskAlertPreferences.queryOptions()
        );
        toast.success("Risk alert preferences saved.");
      },
      onError: (error) => toast.error(error.message),
    })
  );

  const toggleCategory = (category: RiskCategory, checked: boolean) => {
    setCategories((prev) => {
      if (checked) {
        return prev.includes(category) ? prev : [...prev, category];
      }
      if (prev.length <= 1) {
        toast.error("Select at least one risk category to monitor.");
        return prev;
      }
      return prev.filter((item) => item !== category);
    });
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    updatePrefs.mutate({
      enabled,
      inAppEnabled,
      minSeverity,
      minConfidence: Number(minConfidence),
      categories,
      digestOnly,
    });
  };

  return (
    <Card id="risk-alerts">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-lg">
          <ShieldAlertIcon className="size-4" aria-hidden="true" />
          Post-Meeting Risk Alerts
        </CardTitle>
        <CardDescription>
          Choose when post-meeting alerts are raised for unresolved blockers,
          delivery risks, owner gaps, and repeated concerns.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <Label htmlFor="risk-alerts-enabled">
                Enable post-meeting risk alerts
              </Label>
              <p className="text-xs text-muted-foreground">
                Evaluate newly processed transcripts against your thresholds.
              </p>
            </div>
            <Switch
              id="risk-alerts-enabled"
              checked={enabled}
              onCheckedChange={setEnabled}
              disabled={prefsQuery.isPending}
            />
          </div>

          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <Label htmlFor="risk-alerts-inapp">In-app alert banners</Label>
              <p className="text-xs text-muted-foreground">
                Show unread risk alerts in the navigation bar and meeting view.
              </p>
            </div>
            <Switch
              id="risk-alerts-inapp"
              checked={inAppEnabled}
              onCheckedChange={setInAppEnabled}
              disabled={!enabled || prefsQuery.isPending}
            />
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="risk-min-severity">Minimum severity</Label>
              <Select
                value={minSeverity}
                onValueChange={(value) => setMinSeverity(value as RiskSeverity)}
                disabled={!enabled || prefsQuery.isPending}
              >
                <SelectTrigger id="risk-min-severity">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SEVERITY_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label htmlFor="risk-min-confidence">Minimum confidence</Label>
              <Select
                value={minConfidence}
                onValueChange={setMinConfidence}
                disabled={!enabled || prefsQuery.isPending}
              >
                <SelectTrigger id="risk-min-confidence">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {CONFIDENCE_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-2">
            <Label>Monitored categories</Label>
            <div className="grid gap-2 sm:grid-cols-2">
              {CATEGORY_OPTIONS.map((option) => (
                <div key={option.value} className="flex items-center space-x-2">
                  <Checkbox
                    id={`risk-category-${option.value}`}
                    checked={categories.includes(option.value)}
                    disabled={!enabled || prefsQuery.isPending}
                    onCheckedChange={(checked) =>
                      toggleCategory(option.value, checked === true)
                    }
                  />
                  <Label
                    htmlFor={`risk-category-${option.value}`}
                    className="text-sm font-normal cursor-pointer"
                  >
                    {option.label}
                  </Label>
                </div>
              ))}
            </div>
          </div>

          <div className="flex items-center space-x-2">
            <Checkbox
              id="risk-digest-only"
              checked={digestOnly}
              disabled={!enabled || prefsQuery.isPending}
              onCheckedChange={(checked) => setDigestOnly(checked === true)}
            />
            <Label
              htmlFor="risk-digest-only"
              className="text-sm font-normal cursor-pointer"
            >
              Group meeting findings into a single post-meeting digest alert
            </Label>
          </div>

          <Button
            type="submit"
            disabled={prefsQuery.isPending || updatePrefs.isPending}
          >
            {updatePrefs.isPending && (
              <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
            )}
            Save Alert Preferences
          </Button>
        </form>
      </CardContent>
    </Card>
  );
};
