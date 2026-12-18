import React from "react";
import { Activity } from "lucide-react";
import { useI18n } from "../../application/i18n/I18nProvider";
import { RippleButton } from "../ui/ripple";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
export function MonitorNavButton({
  active,
  collapsed,
  onClick,
}: {
  active: boolean;
  collapsed: boolean;
  onClick: () => void;
}) {
  const { t } = useI18n();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <RippleButton
          variant={active ? "secondary" : "ghost"}
          onClick={onClick}
          aria-label={t("monitor.title")}
          aria-current={active ? 'page' : undefined}
        >
          <Activity size={20} strokeWidth={1.75} aria-hidden />
          {!collapsed && <span className="max-w-full truncate">{t("monitor.title")}</span>}
        </RippleButton>
      </TooltipTrigger>
      <TooltipContent side="right">{t("monitor.title")}</TooltipContent>
    </Tooltip>
  );
}
