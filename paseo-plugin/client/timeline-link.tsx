import { type PluginTimelineItemProps, useAgent } from "@getpaseo/plugin/client";
import { Icon, Markdown, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { z } from "zod";
import { buildPreviewScope } from "../shared/link-parser";

export const cuaTimelineSegmentSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("markdown"),
    text: z.string(),
  }),
  z.object({
    type: z.literal("cua_link"),
    label: z.string(),
    scope: z.string().nullable(),
  }),
]);

export const cuaTimelineMessageSchema = z.object({
  segments: z.array(cuaTimelineSegmentSchema).min(1),
});

export type CuaTimelineMessageData = z.output<typeof cuaTimelineMessageSchema>;

export function createCuaTimelineMessage(
  openLivePreview: (workspaceId: string, agentId: string) => void,
) {
  return function CuaTimelineMessage({
    agentId,
    item,
    theme,
  }: PluginTimelineItemProps<CuaTimelineMessageData>) {
    const workspaceId = useAgent(agentId, (agent) => agent.workspaceId);
    const toast = useToast();

    const styles = useMemo(
      () => ({
        root: {
          gap: 6,
        },
        linkButton: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          alignSelf: "flex-start" as const,
          flexWrap: "wrap" as const,
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        linkLabel: {
          color: theme.colors.accent,
          fontSize: 13,
          fontWeight: "600" as const,
          textDecorationLine: "underline" as const,
        },
        linkHint: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
        },
      }),
      [theme],
    );

    const handleOpen = (scope: string | null) => {
      if (!workspaceId) {
        toast.error("Workspace unavailable for this agent.");
        return;
      }
      const expectedScope = buildPreviewScope(agentId);
      if (!expectedScope) {
        toast.error("Invalid Paseo agent session scope.");
        return;
      }
      if (scope !== null && scope !== expectedScope) {
        toast.error("Blocked cross-session Computer Use link.");
        return;
      }
      openLivePreview(workspaceId, agentId);
      if (scope === null) {
        toast.show(
          "Opened Explorer preview. Check PASEO_AGENT_ID propagation if this link lacked a session scope.",
          { variant: "info" },
        );
      }
    };

    return (
      <View style={styles.root}>
        {item.data.segments.map((seg, index) => {
          if (seg.type === "markdown") {
            return <Markdown key={`md-${index}`}>{seg.text}</Markdown>;
          }
          return (
            <Pressable
              key={`cua-${index}`}
              accessibilityRole="button"
              accessibilityLabel={`${seg.label} — Open in Side Panel`}
              onPress={() => handleOpen(seg.scope)}
              style={styles.linkButton}
            >
              <Icon name="Monitor" size={14} color={theme.colors.accent} />
              <Text style={styles.linkLabel}>{seg.label}</Text>
              <Text style={styles.linkHint}>Side Panel</Text>
            </Pressable>
          );
        })}
      </View>
    );
  };
}
