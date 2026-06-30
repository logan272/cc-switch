import { useState, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Save, Loader2, Info, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useAppProxyConfig, useUpdateAppProxyConfig } from "@/lib/query/proxy";
import { useProvidersQuery } from "@/lib/query/queries";
import type { SubagentModelRoute } from "@/types/proxy";

export interface SubagentRoutingPanelProps {
  appType: string;
  disabled?: boolean;
}

const NONE_VALUE = "__none__";

/**
 * Claude Subagent 分流配置（POC）
 *
 * 支持两类规则：
 *  - Header 规则：请求带 `x-claude-code-agent-id` / `cc_is_subagent=true` 时，
 *    整体 subagent 流量改用所选供应商（覆盖 builtin + 自定义 subagent）。
 *  - Model 规则：按 custom subagent frontmatter 的 `model` 字段精确匹配，
 *    命中后改用指定供应商（优先于 Header 规则）。
 */
export function SubagentRoutingPanel({
  appType,
  disabled = false,
}: SubagentRoutingPanelProps) {
  const { data: config, isLoading } = useAppProxyConfig(appType);
  const updateConfig = useUpdateAppProxyConfig();
  const { data: providersData } = useProvidersQuery(appType as never);

  const providers = providersData?.providers ?? {};
  const providerList = Object.values(providers);

  const [subagentProviderId, setSubagentProviderId] = useState<string>("");
  const [modelRoutes, setModelRoutes] = useState<SubagentModelRoute[]>([]);

  useEffect(() => {
    if (config) {
      setSubagentProviderId(config.subagentProviderId ?? "");
      setModelRoutes(config.subagentModelRoutes ?? []);
    }
  }, [config]);

  const handleSave = async () => {
    if (!config) return;
    const cleanedRoutes = modelRoutes
      .map((r) => ({ model: r.model.trim(), providerId: r.providerId }))
      .filter((r) => r.model !== "" && r.providerId !== "");

    try {
      await updateConfig.mutateAsync({
        ...config,
        subagentProviderId: subagentProviderId || null,
        subagentModelRoutes: cleanedRoutes,
      });
      toast.success("Subagent 分流配置已保存", { closeButton: true });
    } catch (e) {
      toast.error("保存失败: " + String(e));
    }
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center p-4">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const isDisabled = disabled || updateConfig.isPending;

  return (
    <div className="space-y-4">
      <div>
        <h4 className="text-sm font-semibold">Subagent 分流（POC）</h4>
        <p className="text-xs text-muted-foreground">
          把 Claude Code 的 subagent 流量分流到更便宜的供应商，主线程仍走当前供应商。
        </p>
      </div>

      <Alert>
        <Info className="h-4 w-4" />
        <AlertDescription className="text-xs">
          规则优先级：先按 <b>Model 字段</b>精确匹配，未命中再按 <b>Header
          标记</b>（x-claude-code-agent-id / cc_is_subagent）分流。所选供应商需配好模型映射。
        </AlertDescription>
      </Alert>

      {/* Header 规则 */}
      <div className="space-y-2">
        <Label className="text-sm">Header 规则：subagent 供应商</Label>
        <Select
          value={subagentProviderId || NONE_VALUE}
          onValueChange={(v) =>
            setSubagentProviderId(v === NONE_VALUE ? "" : v)
          }
          disabled={isDisabled}
        >
          <SelectTrigger>
            <SelectValue placeholder="不分流（默认）" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE_VALUE}>不分流（默认）</SelectItem>
            {providerList.map((p) => (
              <SelectItem key={p.id} value={p.id}>
                {p.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/* Model 规则 */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label className="text-sm">Model 规则：按 subagent model 字段分流</Label>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isDisabled}
            onClick={() =>
              setModelRoutes([...modelRoutes, { model: "", providerId: "" }])
            }
          >
            <Plus className="h-3.5 w-3.5 mr-1" />
            添加规则
          </Button>
        </div>
        {modelRoutes.length === 0 && (
          <p className="text-xs text-muted-foreground">
            暂无规则。示例：model = <code>demo-cheap-model</code> → 某供应商。
          </p>
        )}
        {modelRoutes.map((route, idx) => (
          <div key={idx} className="flex items-center gap-2">
            <Input
              className="flex-1"
              placeholder="subagent model 字段，如 demo-cheap-model"
              value={route.model}
              disabled={isDisabled}
              onChange={(e) => {
                const next = [...modelRoutes];
                next[idx] = { ...next[idx], model: e.target.value };
                setModelRoutes(next);
              }}
            />
            <Select
              value={route.providerId || NONE_VALUE}
              disabled={isDisabled}
              onValueChange={(v) => {
                const next = [...modelRoutes];
                next[idx] = {
                  ...next[idx],
                  providerId: v === NONE_VALUE ? "" : v,
                };
                setModelRoutes(next);
              }}
            >
              <SelectTrigger className="w-48">
                <SelectValue placeholder="选择供应商" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE_VALUE}>选择供应商</SelectItem>
                {providerList.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={isDisabled}
              onClick={() =>
                setModelRoutes(modelRoutes.filter((_, i) => i !== idx))
              }
            >
              <Trash2 className="h-4 w-4 text-destructive" />
            </Button>
          </div>
        ))}
      </div>

      <div className="flex justify-end">
        <Button onClick={handleSave} disabled={isDisabled}>
          {updateConfig.isPending ? (
            <Loader2 className="h-4 w-4 mr-2 animate-spin" />
          ) : (
            <Save className="h-4 w-4 mr-2" />
          )}
          保存
        </Button>
      </div>
    </div>
  );
}
