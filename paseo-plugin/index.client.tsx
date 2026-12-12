import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ComputerUsePanel } from "./client/panel";
import { ComputerUseSettings } from "./client/settings";
import {
  createCuaTimelineMessage,
  cuaTimelineMessageSchema,
} from "./client/timeline-link";
import { parseCuaPreviewMessage } from "./shared/link-parser";

export default function contribute(client: PluginClientContext) {
  const openLivePreview = (workspaceId: string, agentId: string) => {
    client.openPanel("live-preview", {
      workspaceId,
      agentId,
      location: "explorer",
    });
  };

  const CuaTimelineMessage = createCuaTimelineMessage(openLivePreview);

  const removers = [
    client.addAgentPanel({
      id: "live-preview",
      title: "Computer Use",
      icon: "Monitor",
      locations: ["workspace", "explorer"],
      Component: ComputerUsePanel,
    }),
    client.addTimelineTransformer({
      id: "cua-live-link",
      query: { itemType: "assistant_message" },
      transform({ item, phase }) {
        if (item.type !== "assistant_message" || phase !== "complete") {
          return undefined;
        }
        const segments = parseCuaPreviewMessage(item.text);
        if (!segments) return undefined;
        return {
          items: [
            {
              type: "plugin",
              kind: "cua-live-message",
              version: 1,
              data: { segments },
            },
          ],
        };
      },
    }),
    client.addTimelineRenderer({
      kind: "cua-live-message",
      version: 1,
      schema: cuaTimelineMessageSchema,
      Component: CuaTimelineMessage,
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
        openPanel("live-preview", { location: "explorer" });
      },
    }),
  ];

  return () => {
    for (const remove of removers) {
      remove();
    }
  };
}
