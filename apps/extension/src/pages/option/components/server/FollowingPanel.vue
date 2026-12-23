<template>
  <section class="settings-page following-page">
    <header class="page-heading">
      <div><h2>关注列表</h2><p class="subtitle">按账号管理关注和已知粉丝。</p></div>
      <ActionButton action="add" label="添加关注" :disabled="!accounts.length || busy" @click="openAdd()" />
    </header>
    <div v-if="!accounts.length" class="panel empty">先在账号设置中添加包含 twid 的 X 账号。</div>
    <template v-else>
      <p v-if="actionError || error" class="error" role="alert">{{ actionError || error }}</p>
      <article class="panel" aria-labelledby="following-sync-heading">
        <header class="panel-heading following-sync-heading">
          <div>
            <strong id="following-sync-heading">同步关注名单</strong>
            <p class="muted">定时每 3 小时一次，每批最多 5 页。粉丝只显示已知关系。</p>
          </div>
        </header>
        <ul class="following-sync-accounts">
          <li v-for="{ owner, state } in syncRows" :key="`${owner.id}:${owner.actorId}`" class="following-sync-account">
            <div class="following-sync-controls">
              <strong><template v-if="owner.name?.trim()">{{ owner.name.trim() }} · </template>@{{ owner.username }}</strong>
              <ToggleSwitch :model-value="state.status?.enabled ?? false" :label="`@${owner.username} 的定时同步`"
                :disabled="!state.status || syncBusyOwner !== null || busy" @update:model-value="on => changeSync(owner, on ? 'enable' : 'disable')" />
            </div>
            <div class="following-sync-status">
              <div v-if="state.status" role="status" class="following-sync-progress muted">
                <span class="following-sync-current">
                  <strong>{{ syncPhaseLabel(state.status) }}</strong><template v-if="state.status.pages"> · 本批 {{ state.status.pages }} / 5 页</template>
                </span>
                <span v-if="state.status.progress">已读 {{ state.status.progress.followingPages }} 页<template v-if="state.status.progress.complete">（已读完）</template></span>
                <span>上次完整同步：{{ state.status.lastCompletedAt ? date(state.status.lastCompletedAt) : '尚未同步' }}</span>
                <span v-if="state.status.enabled && state.status.nextRunAt">下次定时同步：{{ date(state.status.nextRunAt) }}</span>
              </div>
              <p v-else-if="!state.readError" class="muted" role="status">正在读取同步状态…</p>
              <div class="toolbar following-sync-actions">
                <ActionButton action="run" :label="`立即同步 @${owner.username} 的关注名单`" :loading="state.status?.status === 'running'"
                  :disabled="!state.status || syncBusyOwner !== null || busy || state.status.status === 'running'" @click="changeSync(owner, 'run')" />
                <ActionButton action="retry" :label="`从头同步 @${owner.username} 的关注名单`"
                  :disabled="!state.status || syncBusyOwner !== null || busy || state.status.status === 'running'" @click="changeSync(owner, 'restart')" />
              </div>
            </div>
            <p v-if="state.actionError || state.readError || state.status?.error" class="error" role="alert">{{ state.actionError || state.readError || state.status?.error }}</p>
          </li>
        </ul>
      </article>
      <article class="panel">
        <div class="panel-heading following-filters gap-3">
          <select v-model="accountId" class="input following-account-filter" aria-label="筛选我的账号" :disabled="busy">
            <option value="">全部账号</option>
            <option v-for="account in accounts" :key="account.id" :value="account.id">{{ account.name }} · @{{ account.username }}</option>
          </select>
          <select v-model="relationship" class="input following-account-filter" aria-label="筛选关注关系" :disabled="busy">
            <option value="all">全部关系</option>
            <option value="following">我关注的</option>
            <option value="followers">关注我的</option>
            <option value="mutual">互相关注</option>
            <option value="history">未关注的记录</option>
          </select>
          <input v-model="search" class="input following-search" aria-label="搜索关注用户" placeholder="搜索名称、用户名或画像" maxlength="200" />
          <span class="muted ml-auto whitespace-nowrap">{{ visibleEntries.length }} 条记录</span>
          <ActionButton action="refresh" label="刷新关注列表" :loading="loading" :disabled="busy" @click="load" />
        </div>
        <div v-if="loading && !entries.length" class="empty">读取关注列表中…</div>
        <div v-else-if="!visibleEntries.length" class="empty">{{ search || relationship !== 'all' ? '没有匹配的用户。' : '暂无记录。可以同步关注名单，或手动添加关注。' }}</div>
        <div v-else class="following-table-scroll" role="region" aria-label="关注记录">
          <table class="data-table following-table">
            <colgroup>
              <col class="following-user-column" />
              <col class="following-owner-column" />
              <col />
              <col class="following-relation-column" />
              <col class="following-actions-column" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">用户</th>
                <th scope="col">我的账号</th>
                <th scope="col">AI 画像</th>
                <th scope="col">关注状态</th>
                <th scope="col" class="right">操作</th>
              </tr>
            </thead>
            <tbody><tr v-for="{ entry, relationshipTime } in pageEntries" :key="entryKey(entry)">
              <td>
                <a :href="`https://x.com/${entry.user.username}`" target="_blank" rel="noopener noreferrer">
                  <strong>{{ entry.user.name || entry.user.username }}<span v-if="entry.user.blueVerified === true"
                    class="following-blue-badge" role="img" aria-label="X 蓝标认证" title="X 蓝标认证">
                    <svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true">
                      <path fill="currentColor" d="M12 1.5a4.6 4.6 0 0 1 3.9 2.2 4.6 4.6 0 0 1 4.4 1.2 4.6 4.6 0 0 1 1.2 4.4 4.6 4.6 0 0 1 0 5.4 4.6 4.6 0 0 1-1.2 4.4 4.6 4.6 0 0 1-4.4 1.2 4.6 4.6 0 0 1-7.8 0 4.6 4.6 0 0 1-4.4-1.2 4.6 4.6 0 0 1-1.2-4.4 4.6 4.6 0 0 1 0-5.4 4.6 4.6 0 0 1 1.2-4.4 4.6 4.6 0 0 1 4.4-1.2A4.6 4.6 0 0 1 12 1.5Z" />
                      <path d="m7.7 12 2.8 2.8 5.8-5.6" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                  </span></strong>
                  <div class="muted mt-1">@{{ entry.user.username }}</div>
                </a>
                <div class="muted mt-1">{{ sourceLabels[entry.source] }}</div>
                <div class="muted following-relationship-time">
                  <template v-if="relationshipTime"><span :title="relationshipTime.label">{{ relationshipTime.shortLabel }}</span><time :datetime="relationshipTime.iso">{{ relationshipTime.display }}</time></template>
                  <template v-else>关系建立时间未知</template>
                </div>
              </td>
              <td>{{ entry.account.name }}<div class="muted mt-1">@{{ entry.account.username }}</div></td>
              <td>
                <p v-if="entry.summary" class="portrait-excerpt">{{ entry.summary }}</p>
                <p v-if="entry.summaryStatus !== 'done'" :class="entry.summaryStatus === 'failed' ? 'text-red-600 text-xs' : 'muted'">{{ summaryLabels[entry.summaryStatus] }}</p>
                <p v-else-if="!entry.summary" class="muted">暂无画像</p>
              </td>
              <td><span :class="entry.status === 'following' ? 'text-emerald-600' : entry.status === 'uncertain' ? 'text-amber-600' : 'muted'">{{ relationshipLabel(entry) }}</span>
                <p v-if="entry.error" class="text-red-600 text-xs mt-1 max-w-xs">{{ entry.error }}</p>
              </td>
              <td><div class="toolbar justify-end following-row-actions">
                <ActionButton action="refresh" :label="`核对 @${entry.user.username} 的关注关系`" :disabled="busy || entry.status === 'pending'" @click="refreshRelation(entry)" />
                <ActionButton action="profile" :label="`查看 @${entry.user.username} 的用户画像`" @click="detailId = entryKey(entry)" />
                <ActionButton v-if="entry.status === 'following'" action="unfollow" :label="`取消关注 @${entry.user.username}`" :disabled="busy" @click="removeEntry = entry" />
                <ActionButton v-else-if="entry.status === 'not_following'" action="follow" :label="`${entry.followedBy ? '回关' : '关注'} @${entry.user.username}`" :disabled="busy" @click="openAdd(entry)" />
                <ActionButton action="delete" :label="`删除 @${entry.user.username} 的本地记录`" :disabled="busy || entry.status === 'pending'" @click="deleteRecord(entry)" />
              </div></td>
            </tr></tbody>
          </table>
        </div>
        <footer v-if="visibleEntries.length" class="following-pagination">
          <span class="muted" role="status">第 {{ (page - 1) * pageSize + 1 }}–{{ Math.min(page * pageSize, visibleEntries.length) }} 条，共 {{ visibleEntries.length }} 条</span>
          <div class="toolbar">
            <select v-model.number="pageSize" class="input following-page-size" aria-label="每页记录数" :disabled="busy">
              <option :value="20">20 条 / 页</option>
              <option :value="50">50 条 / 页</option>
              <option :value="100">100 条 / 页</option>
            </select>
            <ActionButton action="previous" label="上一页" :disabled="busy || page <= 1" @click="page--" />
            <span class="muted whitespace-nowrap" aria-label="当前页码">{{ page }} / {{ pageCount }}</span>
            <ActionButton action="next" label="下一页" :disabled="busy || page >= pageCount" @click="page++" />
          </div>
        </footer>
      </article>
    </template>
    <OptionDialog :open="adding" title="添加关注" :close-disabled="busy" @close="adding = false">
      <label class="field mb-3">使用账号<select v-model="addAccountId" class="input" :disabled="busy || !!addEntry">
        <option disabled value="">选择执行账号</option>
        <option v-for="account in accounts" :key="account.id" :value="account.id">{{ account.name }} · @{{ account.username }}</option>
      </select></label>
      <label class="field">X 用户名<input v-model="username" class="input" placeholder="@username" :disabled="busy" :readonly="!!addEntry" @keydown.enter="add" /></label>
      <p v-if="dialogError" class="error mt-3">{{ dialogError }}</p>
      <template #footer><div class="toolbar justify-end"><ActionButton action="cancel" label="取消" :disabled="busy" @click="adding = false" /><ActionButton action="follow" label="关注用户" :loading="busy" :disabled="!addAccountId || !username.trim()" @click="add" /></div></template>
    </OptionDialog>
    <OptionDialog :open="!!removeEntry" title="取消关注" :close-disabled="busy" @close="removeEntry = null">
      <p>使用「{{ removeEntry?.account.name }} · @{{ removeEntry?.account.username }}」读取最新 Profile 并取消关注 @{{ removeEntry?.user.username }}？</p><p class="muted mt-2">本地用户信息和画像会保留。</p>
      <p v-if="dialogError" class="error mt-3">{{ dialogError }}</p>
      <template #footer><div class="toolbar justify-end"><ActionButton action="cancel" label="返回" :disabled="busy" @click="removeEntry = null" /><ActionButton action="unfollow" label="取消关注" :loading="busy" @click="unfollow" /></div></template>
    </OptionDialog>
    <UserPortraitDialog v-if="detail" v-model="summaryText" :open="!!detailId" :user="detail.user"
      :evidence="detail.summaryEvidence ?? []" :busy="busy" :updating="summarySubmitting === entryKey(detail) || summaryPending(detail)"
      :saving="summarySaving" :can-save="summaryText !== detail.summary" :error="summaryRequestError || detail.summaryError || ''"
      @close="detailId = ''" @refresh="updateSummary(detail)" @save="saveSummary(detail)" />
  </section>
</template>
<script setup lang="ts">
import { computed, onUnmounted, reactive, ref, watch } from 'vue';
import type { FollowingEntry, FollowingSyncStatus, ManagedAccount } from '@fast-social/contracts';
import ActionButton from '../../../../components/ui/ActionButton.vue';
import ToggleSwitch from '../../../../components/ui/ToggleSwitch.vue';
import { confirmOperation } from '../../../../components/ui/confirm-operation';
import OptionDialog from '../OptionDialog.vue';
import UserPortraitDialog from './UserPortraitDialog.vue';
import { requestLocalService } from '../../../../common/local-service';
import { useServerAdminContext } from '../../use-server-admin';
const { settings, showNotice } = useServerAdminContext();
type FollowingRow = FollowingEntry & { account: Pick<ManagedAccount, 'id' | 'name' | 'username'> };
type RelationshipFilter = 'all' | 'following' | 'followers' | 'mutual' | 'history';
const accounts = computed(() => settings.value?.accounts?.filter(a => a.actorId) ?? []);
const accountId = ref(''), search = ref(''), entries = ref<FollowingRow[]>([]), loading = ref(false), busy = ref(false), error = ref('');
const actionError = ref('');
const relationship = ref<RelationshipFilter>('all');
const visibleEntries = computed(() => entries.value.filter(entry => {
  switch (relationship.value) {
    case 'following': return entry.status === 'following' && entry.followedBy === false;
    case 'followers': return entry.status === 'not_following' && entry.followedBy === true;
    case 'mutual': return entry.status === 'following' && entry.followedBy === true;
    case 'history': return entry.status === 'not_following' && entry.followedBy !== true;
    default: return true;
  }
}));
const page = ref(1), pageSize = ref(20);
const pageCount = computed(() => Math.max(1, Math.ceil(visibleEntries.value.length / pageSize.value)));
const pageEntries = computed(() => visibleEntries.value
  .slice((page.value - 1) * pageSize.value, page.value * pageSize.value)
  .map(entry => ({ entry, relationshipTime: relationshipRecordTime(entry) })));
watch([pageSize, relationship], () => { page.value = 1; });
watch(pageCount, count => { page.value = Math.min(page.value, count); });
const adding = ref(false), addAccountId = ref(''), username = ref(''), dialogError = ref(''), detailId = ref('');
const addEntry = ref<FollowingRow | null>(null), removeEntry = ref<FollowingRow | null>(null);
const entryKey = (entry: FollowingRow) => `${entry.account.id}:${entry.id}`;
const detail = computed(() => entries.value.find(entry => entryKey(entry) === detailId.value));
const summarySubmitting = ref(''), summaryRequestError = ref('');
const summaryText = ref(''), summaryBaseline = ref(''), summarySaving = ref(false), refreshDraft = ref('');
const summaryPending = (entry: FollowingRow) => entry.summaryStatus === 'pending' || entry.summaryStatus === 'running';
const statusLabels = { following: '已关注', not_following: '未关注', pending: '处理中', uncertain: '待核对' };
const summaryLabels = { none: '暂无画像', pending: '画像待生成', running: 'AI 正在生成画像…', failed: '画像生成失败，可查看详情后重试', done: '暂无画像' };
const sourceLabels = { manual: '手动添加', workflow: '动作监听', history: '历史记录', sync: 'X 同步' };
const syncLabels: Record<FollowingSyncStatus['status'], string> = {
  idle: '等待同步', running: '正在同步…', partial: '尚未读完，将从断点继续', done: '同步完成', failed: '同步未完成',
};
function syncPhaseLabel(status: FollowingSyncStatus): string {
  const progress = status.progress;
  if (!progress || status.status === 'done') return syncLabels[status.status];
  if (progress.complete) {
    return status.status === 'running' ? '关注名单已读完，正在保存…' : '关注名单已读完，等待保存';
  }
  const page = progress.followingPages + 1;
  if (status.status === 'running') return `正在查关注 · 第 ${page} 页`;
  return `${status.status === 'failed' ? '同步中断 · ' : ''}从第 ${page} 页继续`;
}
type SyncAccountState = {
  actorId: string;
  status: FollowingSyncStatus | null;
  readError: string;
  actionError: string;
  revision: number;
  reading: boolean;
};
const syncStates = reactive(new Map<string, SyncAccountState>());
const syncRows = computed(() => accounts.value.flatMap(owner => {
  const state = syncStates.get(owner.id);
  return state?.actorId === owner.actorId ? [{ owner, state }] : [];
}));
const syncBusyOwner = ref<string | null>(null);
const syncRunning = computed(() => syncRows.value.some(({ state }) => state.status?.status === 'running'));
let timer: ReturnType<typeof setTimeout> | undefined, searchTimer: ReturnType<typeof setTimeout> | undefined, generation = 0, disposed = false;
const base = (owner: string) => `/api/accounts/${encodeURIComponent(owner)}/following`;
const itemPath = (entry: FollowingRow) => `${base(entry.account.id)}/${encodeURIComponent(entry.id)}`;
const syncPath = (ownerId: string) => `${base(ownerId)}/sync`;
const message = (failure: unknown) => failure instanceof Error ? failure.message : String(failure);
function date(value: string) { return new Date(value).toLocaleString('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}); }

const relationshipDateFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function validRecordDate(value: string | null | undefined) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function relationshipRecordTime(entry: FollowingEntry) {
  const followed = validRecordDate(entry.followedAt);
  const local = validRecordDate(entry.relationshipRecordedAt);
  const useFollowed = followed && (!local || followed <= local);
  const recorded = useFollowed ? followed : local ?? validRecordDate(
    entry.relationshipRecordedAt === undefined && entry.source === 'sync' ? entry.updatedAt : undefined,
  );
  if (!recorded) return null;
  return {
    label: useFollowed ? '关注记录时间' : '本地关系记录时间',
    shortLabel: useFollowed ? '关注记录' : '本地记录',
    iso: recorded.toISOString(),
    display: relationshipDateFormat.format(recorded),
  };
}
function relationshipLabel(entry: FollowingRow) {
  if (entry.followedBy === true) {
    if (entry.status === 'following') return '互相关注';
    if (entry.status === 'not_following') return '关注我的';
  }
  return statusLabels[entry.status];
}

function sameSyncAccount(owner: ManagedAccount, state: SyncAccountState) {
  return !disposed && syncStates.get(owner.id) === state && state.actorId === owner.actorId
    && accounts.value.some(account => account.id === owner.id && account.actorId === owner.actorId);
}

async function refreshSyncStatus(owner: ManagedAccount, state: SyncAccountState) {
  if (syncBusyOwner.value === owner.id || state.reading) return;
  const current = ++state.revision;
  state.reading = true;
  try {
    const status = await requestLocalService<FollowingSyncStatus>(syncPath(owner.id));
    if (current === state.revision && sameSyncAccount(owner, state)) {
      state.status = status;
      state.readError = '';
    }
  } catch (failure) {
    if (current === state.revision && sameSyncAccount(owner, state)) {
      state.status = null;
      state.readError = message(failure);
    }
  } finally {
    if (current === state.revision) state.reading = false;
  }
}

async function changeSync(owner: ManagedAccount, action: 'enable' | 'disable' | 'run' | 'restart') {
  const state = syncStates.get(owner.id);
  const startsSync = action === 'run' || action === 'restart';
  if (!state?.status || !sameSyncAccount(owner, state) || syncBusyOwner.value !== null || busy.value
    || (startsSync && state.status.status === 'running')) return;
  syncBusyOwner.value = owner.id;
  try {
    const account = `「${owner.name} · @${owner.username}」`;
    if (action !== 'disable' && !await confirmOperation({
      title: action === 'enable' ? '启用定时同步' : action === 'restart' ? '从头同步关注名单' : '立即同步关注名单',
      message: action === 'enable'
        ? `每 3 小时使用${account}读取 X 上你关注的用户，每次最多 5 页，计入账号读取额度。不会改变 X 上的关系。是否启用？`
        : action === 'restart'
        ? `使用${account}丢弃本轮尚未完成的分页进度，从第 1 页重新读取关注名单。本地已有记录、画像和删除保护会保留，不改变 X 上的关注关系。本次最多 5 页，仍受 X 实际限流和账号每日额度限制。是否继续？`
        : `使用${account}读取 X 上你关注的用户，本次最多 5 页，计入账号读取额度。是否继续？`,
    })) return;
    if (!state.status || !sameSyncAccount(owner, state) || busy.value || (startsSync && state.status.status === 'running')) return;
    const current = ++state.revision;
    state.reading = false;
    state.actionError = '';
    const saved = await requestLocalService<FollowingSyncStatus>(syncPath(owner.id), startsSync
      ? { method: 'POST', ...(action === 'restart' ? { body: { fromStart: true } } : {}) }
      : { method: 'PUT', body: { enabled: action === 'enable' } });
    if (current === state.revision && sameSyncAccount(owner, state)) {
      state.status = saved;
      state.readError = '';
      showNotice(startsSync ? '已提交同步' : action === 'enable' ? '已启用定时同步' : '已停用定时同步');
    }
  } catch (failure) {
    if (sameSyncAccount(owner, state)) state.actionError = message(failure);
  } finally {
    syncBusyOwner.value = null;
  }
}

async function load() {
  if (disposed) return;
  clearTimeout(timer); clearTimeout(searchTimer); const current = ++generation;
  for (const { owner, state } of syncRows.value) void refreshSyncStatus(owner, state);
  const owners = accounts.value.filter(account => !accountId.value || account.id === accountId.value);
  if (!owners.length) { entries.value = []; loading.value = false; return; }
  loading.value = true;
  const query = encodeURIComponent(search.value.trim());
  try {
    const results = await Promise.all(owners.map(async ({id, name, username}) => {
      const result = await requestLocalService<FollowingEntry[]>(`${base(id)}?q=${query}`);
      return result.map(entry => ({...entry, account: {id, name, username}}));
    }));
    if (current === generation && !disposed) {
      entries.value = results.flat().sort((a, b) => (b.followedAt || b.updatedAt).localeCompare(a.followedAt || a.updatedAt) || entryKey(a).localeCompare(entryKey(b)));
      error.value = '';
    }
  } catch (e) { if (current === generation && !disposed) error.value = e instanceof Error ? e.message : String(e); }
  finally { if (current === generation && !disposed) { loading.value = false; timer = setTimeout(load, syncRunning.value || entries.value.some(e => summaryPending(e) || e.status === 'pending') ? 2000 : 5000); } }
}
watch(accounts, owners => {
  const ids = new Set(owners.map(owner => owner.id));
  for (const id of syncStates.keys()) if (!ids.has(id)) syncStates.delete(id);
  for (const owner of owners) {
    if (syncStates.get(owner.id)?.actorId !== owner.actorId) {
      syncStates.set(owner.id, { actorId: owner.actorId, status: null, readError: '', actionError: '', revision: 0, reading: false });
    }
  }
}, { immediate: true });
watch([accounts, accountId], () => {
  if (accountId.value && !accounts.value.some(a => a.id === accountId.value)) { accountId.value = ''; return; }
  generation++; page.value = 1; entries.value = []; detailId.value = ''; removeEntry.value = null; adding.value = false; error.value = ''; actionError.value = ''; void load();
}, {immediate:true});
watch(search, () => { generation++; page.value = 1; clearTimeout(timer); clearTimeout(searchTimer); searchTimer = setTimeout(load, 250); });
watch(removeEntry, () => { dialogError.value = ''; });
watch(() => [detailId.value, detail.value?.summary, detail.value?.summaryStatus] as const, ([id, text, status], [previousId]) => {
  if (id !== previousId) { summaryText.value = text ?? ''; summaryRequestError.value = ''; refreshDraft.value = ''; }
  else if (summaryText.value === summaryBaseline.value || (refreshDraft.value === id && status === 'done')) summaryText.value = text ?? '';
  summaryBaseline.value = text ?? '';
  if (status === 'done' || status === 'failed') refreshDraft.value = '';
});
onUnmounted(() => { disposed = true; generation++; clearTimeout(timer); clearTimeout(searchTimer); });
function openAdd(entry?: FollowingRow) {
  addEntry.value = entry ?? null;
  username.value = entry?.user.username ?? '';
  addAccountId.value = entry?.account.id ?? (accountId.value || (accounts.value.length === 1 ? accounts.value[0]!.id : ''));
  dialogError.value = ''; adding.value = true;
}
async function add() {
  if (busy.value || !username.value.trim() || !accounts.value.some(a => a.id === addAccountId.value)) return;
  const owner = accounts.value.find(a => a.id === addAccountId.value)!;
  const target = username.value.trim();
  const record = addEntry.value;
  if (!await confirmOperation({title: '确认添加关注', message: `使用「${owner.name} · @${owner.username}」读取 ${target} 的 Profile 并关注，随后抓取近期 Post 并调用 AI 生成画像。是否继续？`})) return;
  if (disposed || busy.value || !adding.value || addAccountId.value !== owner.id || username.value.trim() !== target
    || !accounts.value.some(account => account.id === owner.id && account.actorId === owner.actorId)
    || (record && !entries.value.some(row => entryKey(row) === entryKey(record) && row.user.id === record.user.id))) return;
  busy.value = true; dialogError.value = '';
  const targetId = record?.user.id;
  try {
    await requestLocalService(base(owner.id), { method: 'POST', body: { username: target, ...(targetId ? { targetId } : {}) } });
    adding.value = false;
    showNotice('已关注，画像将在后台生成');
  }
  catch (e) { dialogError.value = e instanceof Error ? e.message : String(e); }
  finally { busy.value = false; await load(); }
}
async function unfollow() {
  if (!removeEntry.value || busy.value) return;
  busy.value = true; dialogError.value = '';
  try { await requestLocalService(`${itemPath(removeEntry.value)}/unfollow`, {method:'POST'}); removeEntry.value = null; showNotice('已取消关注'); }
  catch (e) { dialogError.value = e instanceof Error ? e.message : String(e); }
  finally { busy.value = false; await load(); }
}
async function deleteRecord(entry: FollowingRow) {
  if (busy.value || entry.status === 'pending') return;
  const key = entryKey(entry);
  if (!await confirmOperation({
    title: '删除本地关注记录',
    message: `删除「${entry.account.name} · @${entry.account.username}」下 @${entry.user.username} 的本地记录和画像？这不会改变 X 上的关系。之后同步不会自动加回；手动添加可重新显示。`,
  })) return;
  const current = entries.value.find(row => entryKey(row) === key && row.actorId === entry.actorId && row.user.id === entry.user.id);
  if (disposed || busy.value || !current || current.status === 'pending') return;
  busy.value = true;
  actionError.value = '';
  try {
    const result = await requestLocalService<{ deleted: true }>(itemPath(entry), { method: 'DELETE' });
    if (result?.deleted !== true) throw new Error('本地服务没有确认删除，请刷新列表核对。');
    generation++;
    entries.value = entries.value.filter(row => entryKey(row) !== key);
    if (detailId.value === key) detailId.value = '';
    showNotice('本地记录已删除');
    await load();
  } catch (failure) {
    actionError.value = message(failure);
  } finally {
    busy.value = false;
  }
}
async function action(entry: FollowingRow, operation: 'refresh'|'summary') {
  if (busy.value || (operation === 'summary' && summaryPending(entry))) return;
  if (!await confirmOperation({title: operation === 'summary' ? '确认更新画像' : '确认核对关注关系', message: operation === 'summary'
    ? `使用「${entry.account.name} · @${entry.account.username}」读取 @${entry.user.username} 的 Profile 和近期 Post，调用 AI 重新生成画像。是否继续？`
    : `使用「${entry.account.name} · @${entry.account.username}」读取 @${entry.user.username} 的最新 Profile，核对关注关系。是否继续？`})) return;
  if (busy.value || (operation === 'summary' && (detailId.value !== entryKey(entry) || !detail.value || summaryPending(detail.value)))) return;
  busy.value = true; error.value = '';
  if (operation === 'summary') { summarySubmitting.value = entryKey(entry); summaryRequestError.value = ''; }
  try {
    await requestLocalService(`${itemPath(entry)}/${operation}`, {method:'POST'});
    if (operation === 'summary') refreshDraft.value = entryKey(entry);
    await load();
  }
  catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (operation === 'summary' && detailId.value === entryKey(entry)) summaryRequestError.value = message;
    else error.value = message;
  }
  finally { busy.value = false; if (operation === 'summary') summarySubmitting.value = ''; }
}
async function saveSummary(entry: FollowingRow) {
  if (busy.value || summaryPending(entry)) return;
  busy.value = true; summarySaving.value = true; summaryRequestError.value = '';
  const text = summaryText.value;
  try {
    const saved = await requestLocalService<FollowingEntry>(`${itemPath(entry)}/summary`, {method: 'PUT', body: {text}});
    generation++;
    entries.value = entries.value.map(row => entryKey(row) === entryKey(entry) ? {...saved, account: entry.account} : row);
    summaryText.value = summaryBaseline.value = saved.summary;
    showNotice('画像已保存');
    await load();
  } catch (e) { summaryRequestError.value = e instanceof Error ? e.message : String(e); }
  finally { busy.value = false; summarySaving.value = false; }
}
const refreshRelation = (entry: FollowingRow) => action(entry, 'refresh');
const updateSummary = (entry: FollowingRow) => action(entry, 'summary');
</script>
<style scoped>
:global(html:has(.following-page)) { overflow-y:scroll; }
.following-filters { flex-wrap:wrap; }
.following-sync-heading { align-items:center; gap:12px; flex-wrap:wrap; }
.following-sync-heading p { font-weight:400; margin-top:5px; line-height:1.6; }
.following-sync-accounts { list-style:none; margin:0; padding:0; }
.following-sync-account { padding:12px 18px 10px; }
.following-sync-account + .following-sync-account { border-top:1px solid #e8edf5; }
.following-sync-controls { display:flex; align-items:center; gap:12px; }
.following-sync-controls strong { font-size:13px; overflow-wrap:anywhere; }
.following-sync-status { display:flex; align-items:center; gap:10px; justify-content:space-between; margin-top:4px; }
.following-sync-actions { flex-wrap:nowrap; }
.following-sync-progress { display:flex; flex-wrap:wrap; gap:6px 16px; }
.following-sync-current { flex-basis:100%; }
.following-sync-account .error { margin:6px 0 0; }
.following-account-filter { width:auto; max-width:100%; font-weight:400; }
.following-search { flex:1; min-width:180px; max-width:340px; font-weight:400; }
.following-table-scroll { min-width:0; overflow-x:auto; }
.following-table { min-width:860px; table-layout:fixed; }
.following-user-column { width:21%; }
.following-owner-column { width:17%; }
.following-relation-column { width:138px; }
.following-actions-column { width:212px; }
.following-table td { overflow-wrap:anywhere; }
.following-table .following-row-actions { flex-wrap:nowrap; }
.following-blue-badge { display:inline-flex; vertical-align:-2px; margin-inline-start:4px; color:#1d9bf0; }
.following-page .following-relationship-time { margin-top:2px; font-size:11px; line-height:1.5; }
.following-relationship-time time { margin-inline-start:4px; white-space:nowrap; }
.following-pagination { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; padding:12px 18px; border-top:1px solid #e8edf5; }
.following-page-size { width:auto; }
.portrait-excerpt { font-size:12px; line-height:1.7; white-space:pre-line; display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; }
</style>
