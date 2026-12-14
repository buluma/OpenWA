import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertCircle,
  Archive,
  ArrowLeft,
  Bell,
  BellOff,
  CircleDashed,
  Loader2,
  Megaphone,
  MessageSquarePlus,
  Pin,
  Plus,
  Search,
} from 'lucide-react';
import type { UseQueryResult } from '@tanstack/react-query';
import type { Channel, Chat, ContactStatusGroup, Session } from '../../services/api';
import { useRole } from '../../hooks/useRole';
import { CHAT_LIST_FILTERS, type ChatListFilter } from '../../utils/chatFilters';
import { chatDisplayName, savedChatName } from '../../utils/chatIdentity';
import { contactSnippet, isVCardBody } from '../../utils/vcard';
import ChatAvatar from './ChatAvatar';
import ChatRowMenu from './ChatRowMenu';
import type { ChatRowActions } from './chatActionItems';

export type ChatsTab = 'chats' | 'channels' | 'status';

interface ChatSidebarProps {
  sessions: Session[];
  selectedSessionId: string;
  onSelectSession: (sessionId: string) => void;
  activeTab: ChatsTab;
  onSwitchTab: (tab: ChatsTab) => void;
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  onComposeStatus: () => void;
  formatChatTime: (timestamp?: number) => string;
  /** New-message alerts (a tone and a browser notification) for the session shown, turned on and off by the bell. */
  messageAlerts?: { enabled: boolean; onToggle: () => void };
  /** Opens the new-chat panel; absent for a key that cannot write. */
  onNewChat?: () => void;
  /** The new-chat panel, rendered in place of the lists while it is open. */
  newChatPanel?: ReactNode;
  chatsTab: {
    loading: boolean;
    /** Set when the filter in use cannot be decided because the address book could not be read. */
    filterError?: { retrying: boolean; onRetry: () => void };
    chats: Chat[];
    filter: ChatListFilter;
    onFilterChange: (filter: ChatListFilter) => void;
    /** The actions behind the chevron on a group or 1:1 row. */
    rowActions?: ChatRowActions;
    /** The archive: how many chats it holds, whether the list shows it, and the switch between the two. */
    archive?: { count: number; showing: boolean; onToggle: () => void };
    activeChatId?: string;
    pictures?: Record<string, string | null>;
    /** Unsent composer text by chat id, for the selected session. The row of the open chat does not show it. */
    drafts?: Record<string, string>;
    /** `byPointer` says the row was clicked with a mouse, a pen or a finger, where a key leaves it unset. */
    onSelectChat: (chat: Chat, byPointer?: boolean) => void;
  };
  channelsTab: {
    engineLoading: boolean;
    supported: boolean;
    query: UseQueryResult<Channel[], Error>;
    channels: Channel[];
    activeChannelId?: string;
    onSelectChannel: (channel: Channel) => void;
  };
  statusTab: {
    loading: boolean;
    error: boolean;
    groups: ContactStatusGroup[];
    activeContactId: string | null;
    onSelectContact: (contactId: string) => void;
  };
}

// LEFT SIDEBAR: session selector, Chats/Channels/Status tab bar, search, and the per-tab lists.
// The page owns all queries/state; this component renders them and reports interactions up.
function ChatSidebar({
  sessions,
  selectedSessionId,
  onSelectSession,
  activeTab,
  onSwitchTab,
  searchQuery,
  onSearchQueryChange,
  onComposeStatus,
  formatChatTime,
  messageAlerts,
  onNewChat,
  newChatPanel,
  chatsTab,
  channelsTab,
  statusTab,
}: ChatSidebarProps) {
  const { t } = useTranslation();
  // Posting a status needs an operator key; a read-only key would only reach a 403.
  const { canWrite } = useRole();

  // Contact shares store the raw vCard in lastMessage; show name/phone (or a label) instead.
  const formatLastMessageSnippet = (chat: Chat) =>
    chat.lastMessageType === 'contact' || isVCardBody(chat.lastMessage)
      ? contactSnippet(chat.lastMessage, `👤 ${t('chats.media.contact')}`)
      : chat.lastMessage || '';

  // Row markup for the Chats list: a plain function (not memoized) since it closes over
  // render-scoped props (chatsTab.activeChatId, chatsTab.pictures) that already change every
  // render.
  const renderChatRow = (chat: Chat) => {
    const isActive = chatsTab.activeChatId === chat.id;
    const displayName = chatDisplayName(chat);
    const draft = chatsTab.drafts?.[chat.id];
    // Text that is only whitespace is nothing to send, so it is no draft to show either.
    const showDraft = Boolean(draft?.trim()) && !isActive;
    const lastSnippet = formatLastMessageSnippet(chat);
    return (
      <div
        key={chat.id}
        role="button"
        tabIndex={0}
        aria-current={isActive ? 'true' : undefined}
        data-chat-id={chat.id}
        className={`chat-item-card ${isActive ? 'active' : ''}`}
        // A double click's second press would move focus from the message field back to the row, and its click opens
        // nothing, so nothing would return it: that press is refused.
        onMouseDown={e => {
          if (e.detail > 1) e.preventDefault();
        }}
        // A click made with a pointer has a count. One with no press behind it (assistive technology, a script) has
        // none and, like Enter and Space below, leaves focus on the row.
        onClick={e => chatsTab.onSelectChat(chat, e.detail > 0)}
        onKeyDown={e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            chatsTab.onSelectChat(chat);
          }
        }}
      >
        <ChatAvatar pictureUrl={chatsTab.pictures?.[chat.id]} kind={chat.kind} />

        <div className="chat-item-info">
          <div className="chat-item-top">
            {/* The tooltip adds what the text does not say: the id of a chat with no name of its own. */}
            <span className="chat-item-name" title={savedChatName(chat) ? displayName : chat.id}>
              {displayName}
            </span>
            {chat.kind !== 'individual' && chat.kind !== 'unknown' && (
              <span className={`chat-kind-badge kind-${chat.kind}`}>{t(`chats.kind.${chat.kind}`)}</span>
            )}
            {/* Ternary, not `&&`: a chat with no messages carries timestamp 0, and React
                renders the number 0 as text — so `0 && <span/>` painted a literal "0"
                where the time belongs, on every such row. */}
            {chat.timestamp ? <span className="chat-item-time">{formatChatTime(chat.timestamp)}</span> : null}
          </div>
          <div className="chat-item-bottom">
            {/* An empty snippet with a timestamp is a message with no text (a voice note, a sticker,
                an uncaptioned photo), not an empty chat. A parked draft replaces the last-message
                preview until the room is open again. Its label stands beside the snippet, not in it:
                inside, the label's first letter would set the direction of the whole line, and a draft
                written the other way round would lose its start to the ellipsis. */}
            {showDraft && <span className="chat-item-draft-label">{t('chats.draftLabel')}</span>}
            <span className="chat-item-snippet" title={(showDraft ? draft : lastSnippet) || undefined}>
              {showDraft
                ? draft
                : lastSnippet || (!chat.timestamp && <span className="no-message">{t('chats.noMessageYet')}</span>)}
            </span>
            {(chat.muted || chat.pinned) && (
              <span className="chat-item-flags">
                {chat.muted && <BellOff size={14} role="img" aria-label={t('chats.rowActions.mutedLabel')} />}
                {chat.pinned && <Pin size={14} role="img" aria-label={t('chats.rowActions.pinnedLabel')} />}
              </span>
            )}
            {/* A negative count is a chat marked unread (Baileys reports -1): a badge with no number. */}
            {chat.unreadCount < 0 ? (
              <span
                className="chat-unread-badge"
                title={t('chats.markedUnread')}
                aria-label={t('chats.markedUnread')}
              />
            ) : chat.unreadCount > 0 ? (
              <span
                className="chat-unread-badge"
                title={t('chats.unreadBadge', { count: chat.unreadCount })}
                aria-label={t('chats.unreadBadge', { count: chat.unreadCount })}
              >
                {chat.unreadCount > 99 ? '99+' : chat.unreadCount}
              </span>
            ) : null}
          </div>
        </div>
      </div>
    );
  };

  if (newChatPanel) {
    return <aside className="chats-sidebar">{newChatPanel}</aside>;
  }

  return (
    <aside className="chats-sidebar">
      <div className="sidebar-header-box">
        {/* Session selector */}
        <div className="session-select-group">
          <label className="form-label" htmlFor="csb-1">
            {t('chats.sessionLabel')}
          </label>
          <select
            id="csb-1"
            value={selectedSessionId}
            onChange={e => onSelectSession(e.target.value)}
            className="session-selector"
          >
            {sessions.map(s => (
              <option key={s.id} value={s.id}>
                {s.name} ({s.phone || t('chats.noPhone')})
              </option>
            ))}
          </select>
        </div>

        {/* Chats / Channels / Status tabs */}
        <div className="chats-tabs" role="tablist">
          {(['chats', 'channels', 'status'] as const).map(tab => (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={activeTab === tab}
              className={`chats-tab ${activeTab === tab ? 'active' : ''}`}
              onClick={() => onSwitchTab(tab)}
            >
              {t(`chats.tab.${tab}`)}
            </button>
          ))}
        </div>

        {/* Search bar, and the New chat button beside it */}
        <div className="chat-search-row">
          <div className="chat-search-input">
            <Search size={18} />
            <input
              type="text"
              placeholder={t('chats.searchPlaceholder')}
              value={searchQuery}
              onChange={e => onSearchQueryChange(e.target.value)}
            />
          </div>
          {messageAlerts && (
            <button
              type="button"
              className={`icon-btn chat-new-button ${messageAlerts.enabled ? 'active' : ''}`}
              onClick={messageAlerts.onToggle}
              title={t('chats.alerts.toggle')}
              aria-label={t('chats.alerts.toggle')}
              aria-pressed={messageAlerts.enabled}
            >
              {messageAlerts.enabled ? <Bell size={20} /> : <BellOff size={20} />}
            </button>
          )}
          {onNewChat && (
            <button
              type="button"
              className="icon-btn chat-new-button"
              onClick={onNewChat}
              title={t('chats.newChat.title')}
              aria-label={t('chats.newChat.title')}
            >
              <MessageSquarePlus size={20} />
            </button>
          )}
        </div>

        {/* Quick filters over the chat list. Toggle buttons, not tabs: the tab bar above already is one. */}
        {activeTab === 'chats' && (
          <div className="chat-filters" role="group" aria-label={t('chats.filters.label')}>
            {CHAT_LIST_FILTERS.map(filter => (
              <button
                key={filter}
                type="button"
                aria-pressed={chatsTab.filter === filter}
                className={`chat-filter-pill ${chatsTab.filter === filter ? 'active' : ''}`}
                onClick={() => chatsTab.onFilterChange(filter)}
              >
                {t(`chats.filters.${filter}`)}
              </button>
            ))}
          </div>
        )}

        {/* Compose a new status — only meaningful on the Status tab. */}
        {activeTab === 'status' && canWrite && (
          <button type="button" className="btn-primary status-compose-trigger" onClick={onComposeStatus}>
            <Plus size={16} />
            {t('chats.status.compose')}
          </button>
        )}
      </div>

      {/* Chat list */}
      {activeTab === 'chats' && (
        <div className="chats-list">
          {/* The archive's entry heads the list, and its view says where it is and leads back. */}
          {!chatsTab.loading && chatsTab.archive && (chatsTab.archive.showing || chatsTab.archive.count > 0) && (
            <button type="button" className="chat-archive-entry" onClick={chatsTab.archive.onToggle}>
              {chatsTab.archive.showing ? <ArrowLeft size={18} /> : <Archive size={18} />}
              <span>
                {chatsTab.archive.showing ? t('chats.rowActions.archivedTitle') : t('chats.rowActions.archivedEntry')}
              </span>
              {!chatsTab.archive.showing && <span className="chat-archive-count">{chatsTab.archive.count}</span>}
            </button>
          )}
          {chatsTab.loading ? (
            <div className="chats-list-loading">
              <Loader2 className="animate-spin" size={24} />
              <span>{t('chats.loadingChats')}</span>
            </div>
          ) : chatsTab.filterError ? (
            <div className="chats-list-empty">
              <AlertCircle size={24} className="text-warn" />
              <span>{t('chats.newChat.contactsError')}</span>
              {/* aria-disabled, not disabled, so the keyboard stays on the button while the read runs; Chats.css dims it. */}
              <button
                type="button"
                className="btn-secondary"
                aria-disabled={chatsTab.filterError.retrying}
                aria-busy={chatsTab.filterError.retrying}
                onClick={() => {
                  if (!chatsTab.filterError?.retrying) chatsTab.filterError?.onRetry();
                }}
              >
                {chatsTab.filterError.retrying && <Loader2 className="animate-spin" size={16} />}
                {t('common.retry')}
              </button>
            </div>
          ) : chatsTab.chats.length === 0 ? (
            <div className="chats-list-empty">
              <span>
                {chatsTab.archive?.showing
                  ? t('chats.rowActions.archiveEmpty')
                  : chatsTab.filter === 'all'
                    ? t('chats.empty')
                    : t('chats.noFilterResults')}
              </span>
            </div>
          ) : (
            chatsTab.chats.map(chat =>
              chatsTab.rowActions && (chat.kind === 'group' || chat.kind === 'individual') ? (
                <div key={chat.id} className="chat-item-wrap has-menu">
                  {renderChatRow(chat)}
                  <ChatRowMenu chat={chat} actions={chatsTab.rowActions} />
                </div>
              ) : (
                renderChatRow(chat)
              ),
            )
          )}
        </div>
      )}

      {/* Channels list — wwjs-only (newsletter/channel API isn't implemented on Baileys, which
          throws 501 for both listing and reading). channelsQuery is gated off entirely on that
          engine, so the branch order below never depends on a request having actually run. */}
      {activeTab === 'channels' && (
        <div className="chats-list">
          {channelsTab.engineLoading ? (
            <div className="chats-list-loading">
              <Loader2 className="animate-spin" size={24} />
            </div>
          ) : !channelsTab.supported ? (
            <div className="chats-list-empty">
              <span>{t('chats.channels.notSupported')}</span>
            </div>
          ) : channelsTab.query.isLoading ? (
            <div className="chats-list-loading">
              <Loader2 className="animate-spin" size={24} />
            </div>
          ) : channelsTab.query.error ? (
            <div className="chats-list-empty">
              <AlertCircle size={24} className="text-warn" />
              <span>{t('chats.channels.notReady')}</span>
            </div>
          ) : (channelsTab.query.data?.length ?? 0) === 0 ? (
            <div className="chats-list-empty">
              <span>{t('chats.channels.empty')}</span>
            </div>
          ) : channelsTab.channels.length === 0 ? (
            // Subscribed, but the search matches none of them.
            <div className="chats-list-empty">
              <span>{t('chats.empty')}</span>
            </div>
          ) : (
            channelsTab.channels.map(ch => (
              <div
                key={ch.id}
                role="button"
                tabIndex={0}
                aria-current={channelsTab.activeChannelId === ch.id ? 'true' : undefined}
                className={`chat-item-card ${channelsTab.activeChannelId === ch.id ? 'active' : ''}`}
                onClick={() => channelsTab.onSelectChannel(ch)}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    channelsTab.onSelectChannel(ch);
                  }
                }}
              >
                <div className="chat-avatar">
                  <Megaphone size={20} />
                </div>
                <div className="chat-item-info">
                  <div className="chat-item-top">
                    <span className="chat-item-name">{ch.name}</span>
                  </div>
                  {ch.subscriberCount != null && (
                    <div className="chat-item-bottom">
                      <span className="chat-item-snippet">
                        {t('chats.channels.subscribers', { count: ch.subscriberCount })}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* Status list — per-contact status groups read from the 24h store. Not engine-gated:
          both engines now have status content. */}
      {activeTab === 'status' && (
        <div className="chats-list">
          {statusTab.loading ? (
            <div className="chats-list-loading">
              <Loader2 className="animate-spin" size={24} />
            </div>
          ) : statusTab.error ? (
            <div className="chats-list-empty">
              <AlertCircle size={24} className="text-warn" />
              <span>{t('chats.status.loadError')}</span>
            </div>
          ) : statusTab.groups.length === 0 ? (
            <div className="chats-list-empty">
              <span>{t('chats.status.empty')}</span>
            </div>
          ) : (
            statusTab.groups.map(group => (
              <div
                key={group.contact.id}
                role="button"
                tabIndex={0}
                aria-current={statusTab.activeContactId === group.contact.id ? 'true' : undefined}
                className={`chat-item-card ${statusTab.activeContactId === group.contact.id ? 'active' : ''}`}
                onClick={() => statusTab.onSelectContact(group.contact.id)}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    statusTab.onSelectContact(group.contact.id);
                  }
                }}
              >
                <div className="chat-avatar">
                  <CircleDashed size={20} />
                </div>
                <div className="chat-item-info">
                  <div className="chat-item-top">
                    <span className="chat-item-name">
                      {group.contact.name ?? group.contact.pushName ?? group.contact.id}
                    </span>
                    <span className="chat-item-time">
                      {formatChatTime(Math.floor(new Date(group.latest).getTime() / 1000))}
                    </span>
                  </div>
                  <div className="chat-item-bottom">
                    <span className="chat-item-snippet">
                      {t('chats.status.itemCount', { count: group.items.length })}
                    </span>
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </aside>
  );
}

export default ChatSidebar;
