import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ComputerUsePanel } from "./client/panel";
import { ComputerUseSettings } from "./client/settings";

export default function contribute(client: PluginClientContext) {
  const removers = [
    client.addAgentPanel({
      id: "live-preview",
      title: "Computer Use",
      icon: "Monitor",
      Component: ComputerUsePanel,
    }),
    client.addSettingsScreen({
      id: "settings",
      title: "Computer Use",
      icon: "Monitor",
      Component: ComputerUseSettings,
    }),
    client.addCommandCenterItem({
      id: "open-live-preview",
      title: "Open Computer Use Live Preview",
      icon: "Monitor",
      keywords: ["computer use", "cua", "mini window", "preview", "小窗"],
      context: "agent",
      onSelect({ openPanel }) {
        openPanel("live-preview");
      },
    }),
  ];

  return () => {
    for (const remove of removers) {
      remove();
    }
  };
}
