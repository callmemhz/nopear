import { memo, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, Switch, Text, View } from 'react-native';
import { router, type Href } from 'expo-router';
import { sessionKey, type AgentRuntime } from '@nopear/protocol';
import {
  formatChildSessionPrompt,
  sameLinkedSessionCard,
  sanitizeLinkName,
  type LinkedSessionCardModel,
} from '@nopear/core';
import { engine, errorText, useEngine } from '../engine';
import { sessionHref } from '../format';
import { mono, usePalette } from '../theme';
import { Icon } from './Icon';

interface AcceptedOffer {
  workerId: string;
  sessionId: string;
  title?: string;
  linkName?: string;
  gitBranch?: string;
}

const RUNTIME_SHORT: Record<AgentRuntime, string> = {
  claude: 'CC',
  codex: 'CX',
  agy: 'AGY',
  grok: 'GK',
  pi: 'API',
};

function SpawnedCard({
  workerId,
  sessionId,
  fallbackTitle,
  fallbackLinkName,
  fallbackGitBranch,
  fallbackRuntime,
  parentWorkerId,
}: {
  workerId: string;
  sessionId: string;
  fallbackTitle: string;
  fallbackLinkName?: string;
  fallbackGitBranch?: string;
  fallbackRuntime?: AgentRuntime;
  parentWorkerId: string;
}) {
  const c = usePalette();
  const liveSession = useEngine((s) => s.sessions[workerId]?.[sessionId]);
  const indexed = useEngine((s) => s.sessionIndex[sessionKey(workerId, sessionId)]);
  const machineLabel = useEngine((s) => s.machines[workerId]?.label ?? workerId);

  const status = liveSession?.status ?? indexed?.status ?? 'idle';
  const promptCount = liveSession?.promptCount ?? 0;
  const title = liveSession?.title || indexed?.title || fallbackTitle || '关联子会话';
  const linkName = liveSession?.linkName || indexed?.linkName || fallbackLinkName;
  const gitBranch = liveSession?.gitBranch || indexed?.gitBranch || fallbackGitBranch;
  const runtime = liveSession?.runtime || indexed?.runtime || fallbackRuntime;
  const recap = (liveSession?.recap || indexed?.recap || '').trim();
  const preview = (liveSession?.preview || indexed?.preview || '').replace(/\s+/g, ' ').trim();
  const summaryText = recap || preview;
  const crossMachine = workerId !== parentWorkerId;

  const dotColor = promptCount > 0 ? c.warn : status === 'running' ? c.ok : status === 'error' ? c.danger : c.faint;
  const statusText = promptCount > 0 ? `待答 ${promptCount}` : status === 'running' ? '运行中' : status === 'error' ? '出错' : '空闲';

  return (
    <Pressable
      onPress={() => router.push(sessionHref(workerId, sessionId) as Href)}
      accessibilityRole="button"
      style={({ pressed }) => ({
        marginVertical: 4,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: c.sep,
        backgroundColor: pressed ? c.hover : c.card,
        gap: 6,
      })}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: dotColor }} />
        <Icon name="fork" size={13} color={c.tint} />
        {linkName ? (
          <View style={{ backgroundColor: c.accentSoft, borderRadius: 5, paddingHorizontal: 5, paddingVertical: 1 }}>
            <Text style={[{ color: c.tint, fontSize: 11, fontWeight: '600' }, mono]}>#{linkName}</Text>
          </View>
        ) : null}
        <Text numberOfLines={1} style={{ flex: 1, color: c.text, fontSize: 14.5, fontWeight: '600' }}>{title}</Text>
        {runtime && runtime !== 'pi' ? (
          <View style={{ backgroundColor: c.hover, borderRadius: 4, paddingHorizontal: 5, paddingVertical: 1 }}>
            <Text style={{ color: c.sub, fontSize: 10, fontWeight: '700' }}>{RUNTIME_SHORT[runtime]}</Text>
          </View>
        ) : null}
        <Text style={{ color: status === 'running' ? c.ok : c.sub, fontSize: 11.5, fontWeight: '600' }}>{statusText}</Text>
        <Icon name="chevronRight" size={14} color={c.faint} />
      </View>
      {crossMachine || gitBranch ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {crossMachine ? (
            <Text style={{ color: c.sub, fontSize: 11.5 }}>机器：{machineLabel}</Text>
          ) : null}
          {gitBranch ? (
            <Text numberOfLines={1} style={[{ color: c.sub, fontSize: 11 }, mono]}>⎇ {gitBranch}</Text>
          ) : null}
        </View>
      ) : null}
      {summaryText ? (
        <Text numberOfLines={2} style={{ color: recap ? c.text : c.sub, fontSize: 12.5, lineHeight: 18 }}>
          {summaryText}
        </Text>
      ) : null}
    </Pressable>
  );
}

function OfferCard({
  card,
  parentWorkerId,
  parentSessionId,
  onAccepted,
}: {
  card: LinkedSessionCardModel;
  parentWorkerId: string;
  parentSessionId?: string;
  onAccepted: (rec: AcceptedOffer) => void;
}) {
  const c = usePalette();
  const projects = useEngine((s) => s.projects);
  const workerInfos = useEngine((s) => s.workerInfo);
  const parentSession = useEngine((s) =>
    parentSessionId ? s.sessions[parentWorkerId]?.[parentSessionId] : undefined,
  );
  const [useWorktree, setUseWorktree] = useState<boolean>(Boolean(card.useWorktree));
  const [launching, setLaunching] = useState(false);

  const targetWorkerId = card.workerId || parentWorkerId;
  const runtime = card.runtime || parentSession?.runtime || 'claude';

  const launch = async () => {
    if (launching) return;
    setLaunching(true);
    try {
      const effectiveProjectId = card.projectId ?? parentSession?.projectId;
      const projectPath = effectiveProjectId ? projects[effectiveProjectId]?.paths?.[targetWorkerId] : undefined;
      const effectiveCwd =
        card.cwd ??
        (targetWorkerId === parentWorkerId ? parentSession?.cwd : projectPath) ??
        workerInfos[targetWorkerId]?.defaultCwd;
      const cleanLink = sanitizeLinkName(card.linkName, card.title);
      const branchName = card.branchName || (cleanLink ? `card/${cleanLink}` : undefined);

      const created = await engine.createSession(targetWorkerId, {
        title: card.title,
        text: formatChildSessionPrompt({
          prompt: card.prompt || card.title,
          background: card.background,
          parentTitle: parentSession?.title,
          parentLinkName: parentSession?.linkName,
          parentSessionId,
          parentWorkerId,
        }),
        runtime,
        ...(card.model || parentSession?.model ? { model: card.model ?? parentSession?.model } : {}),
        ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        ...(parentSessionId ? { parentSessionId, parentWorkerId } : {}),
        ...(cleanLink ? { linkName: cleanLink } : {}),
        ...(useWorktree ? { useWorktree: true, ...(branchName ? { branchName } : {}) } : {}),
      });
      onAccepted({
        workerId: targetWorkerId,
        sessionId: created.id,
        title: created.title,
        linkName: created.linkName ?? cleanLink,
        gitBranch: created.gitBranch,
      });
      router.push(sessionHref(targetWorkerId, created.id) as Href);
    } catch (e) {
      Alert.alert('创建子会话失败', errorText(e));
    } finally {
      setLaunching(false);
    }
  };

  return (
    <View style={{ marginVertical: 6, padding: 12, borderRadius: 12, borderWidth: 1, borderColor: c.tint, backgroundColor: c.card, gap: 10 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: c.accentSoft, borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2 }}>
          <Icon name="fork" size={12} color={c.tint} />
          <Text style={{ color: c.tint, fontSize: 11, fontWeight: '700' }}>建议开卡</Text>
        </View>
        {card.linkName ? (
          <Text style={[{ color: c.sub, fontSize: 11.5 }, mono]}>#{card.linkName}</Text>
        ) : null}
        <Text numberOfLines={1} style={{ flex: 1, color: c.text, fontSize: 14.5, fontWeight: '600' }}>{card.title}</Text>
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <Text style={{ color: c.sub, fontSize: 12.5 }}>独立 Git Worktree 分支</Text>
        <Switch value={useWorktree} onValueChange={setUseWorktree} />
      </View>
      <Pressable
        onPress={() => void launch()}
        disabled={launching}
        accessibilityRole="button"
        style={({ pressed }) => ({
          height: 36,
          borderRadius: 10,
          backgroundColor: c.tint,
          opacity: launching || pressed ? 0.8 : 1,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 6,
        })}
      >
        {launching ? <ActivityIndicator size="small" color={c.tintText} /> : <Icon name="plus" size={14} color={c.tintText} />}
        <Text style={{ color: c.tintText, fontSize: 13.5, fontWeight: '600' }}>新开子会话</Text>
      </Pressable>
    </View>
  );
}

export const LinkedSessionView = memo(
  function LinkedSessionView({
    card,
    parentWorkerId,
    parentSessionId,
  }: {
    card: LinkedSessionCardModel;
    parentWorkerId: string;
    parentSessionId?: string;
  }) {
    const c = usePalette();
    const [accepted, setAccepted] = useState<AcceptedOffer | null>(null);

    if (card.mode === 'spawned' && card.sessionId) {
      return (
        <SpawnedCard
          workerId={card.workerId || parentWorkerId}
          sessionId={card.sessionId}
          fallbackTitle={card.title}
          fallbackLinkName={card.linkName}
          fallbackGitBranch={card.gitBranch}
          fallbackRuntime={card.runtime}
          parentWorkerId={parentWorkerId}
        />
      );
    }

    if (card.mode === 'offer') {
      if (accepted) {
        return (
          <SpawnedCard
            workerId={accepted.workerId}
            sessionId={accepted.sessionId}
            fallbackTitle={accepted.title || card.title}
            fallbackLinkName={accepted.linkName || card.linkName}
            fallbackGitBranch={accepted.gitBranch || card.gitBranch}
            fallbackRuntime={card.runtime}
            parentWorkerId={parentWorkerId}
          />
        );
      }
      return (
        <OfferCard
          card={card}
          parentWorkerId={parentWorkerId}
          parentSessionId={parentSessionId}
          onAccepted={setAccepted}
        />
      );
    }

    if (card.mode === 'error') {
      return (
        <View style={{ marginVertical: 4, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10, backgroundColor: c.dangerSoft }}>
          <Text style={{ color: c.danger, fontSize: 13 }}>{card.title} · 创建失败：{card.errorMessage || '未知错误'}</Text>
        </View>
      );
    }

    return (
      <View style={{ marginVertical: 4, paddingHorizontal: 12, paddingVertical: 10, borderRadius: 12, borderWidth: 1, borderColor: c.sep, backgroundColor: c.card, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <ActivityIndicator size="small" color={c.tint} />
        <Text numberOfLines={1} style={{ flex: 1, color: c.sub, fontSize: 13.5 }}>正在开启子会话：{card.title}</Text>
      </View>
    );
  },
  (p, n) =>
    p.parentWorkerId === n.parentWorkerId &&
    p.parentSessionId === n.parentSessionId &&
    sameLinkedSessionCard(p.card, n.card),
);
