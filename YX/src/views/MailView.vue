<template>
  <div
    ref="layoutEl"
    class="mail-layout"
    :class="{ resizing }"
    :style="{ '--folder-w': `${folderWidth}px`, '--list-w': `${listWidth}px` }"
  >
    <SideNav active="mail" />

    <!-- 文件夹 -->
    <aside class="folder-panel">
      <div class="panel-header" data-tauri-drag-region="deep">
        <h3>邮件</h3>
      </div>
      <div class="compose-entry">
        <button class="compose-button" :disabled="!account || !folders.length" @click="openCompose">
          <AppIcon name="edit" /> 写邮件
        </button>
      </div>
      <ul class="folder-list">
        <li
          v-for="folder in folders"
          :key="folder.name"
          :class="{ active: folder.name === mailbox }"
          @click="openFolder(folder.name)"
        >
          <AppIcon class="folder-icon" :name="mailFolderIcon(folder)" />
          <span class="folder-name">{{ folder.display }}</span>
          <span v-if="unreadOf(folder.name)" class="folder-badge">{{ unreadOf(folder.name) }}</span>
        </li>
        <li :class="{ active: isArchiveView }" title="只存在本机的归档" @click="openFolder(LOCAL_ARCHIVE)">
          <AppIcon class="folder-icon" name="archive" />
          <span class="folder-name">本地归档</span>
          <span v-if="archiveBadge" class="folder-badge muted">{{ archiveBadge }}</span>
        </li>
        <li v-if="!folders.length" class="empty">尚未连接</li>
      </ul>
      <div v-if="drafts.length && !draftsFolder" class="draft-section">
        <div class="draft-head">
          <span>本地草稿</span>
          <span class="draft-count">{{ drafts.length }}</span>
        </div>
        <ul class="draft-list">
          <li v-for="draft in drafts" :key="draft.id" @click="openDraft(draft)">
            <span class="draft-subject">{{ draft.subject || '(无主题)' }}</span>
            <span v-if="draft.serverUid" class="draft-cloud" title="已保存到服务器草稿箱">☁</span>
            <button class="row-delete" :disabled="operating" title="删除草稿" @click.stop="requestDelete([draftKey(draft.id)])" aria-label="删除草稿"><AppIcon name="trash" /></button>
          </li>
        </ul>
      </div>
      <div v-if="outbox.length" class="draft-section">
        <div class="draft-head">
          <span title="发送失败后留在本机、还没发出去的邮件">待发送</span>
          <span class="draft-count">{{ outbox.length }}</span>
        </div>
        <ul class="draft-list">
          <li
            v-for="item in outbox"
            :key="item.id"
            :class="{ focused: outboxFocus === item.id }"
            :title="item.error ? `${item.error}（点击重试）` : '点击重试发送'"
            @click="retryOutbox(item)"
          >
            <span class="draft-subject" :class="{ failed: item.error }">
              {{ item.subject || '(无主题)' }}
            </span>
            <button class="draft-remove" title="移出待发送" @click.stop="removeOutbox(item.id)" aria-label="移出待发送"><AppIcon name="close" /></button>
          </li>
        </ul>
      </div>
      <div class="folder-footer">
        <span class="account" :title="account?.email">{{ account?.email || '未配置账号' }}</span>
        <button class="link" title="管理自定义文件夹" @click="folderDialog.open = true" aria-label="文件夹"><AppIcon name="folder" /></button>
        <button class="link" title="新邮件自动分类规则" @click="rulesDialog.open = true" aria-label="规则"><AppIcon name="rules" /></button>
        <button class="link" @click="openSetup()" title="设置" aria-label="设置"><AppIcon name="settings" /></button>
      </div>
    </aside>

    <div
      class="splitter"
      title="拖动调整文件夹列宽"
      @pointerdown.prevent="startResize('folder', $event)"
    ></div>

    <!-- 邮件列表 -->
    <section class="list-column" :class="{ compact: density === 'compact' }" @keydown="onListKeydown">
      <header class="mail-header" data-tauri-drag-region="deep">
        <h4>{{ currentFolderLabel }}</h4>
        <span class="count">{{ total }} 封</span>
        <button
          v-if="loadedKeys.length"
          class="ghost"
          :title="allLoadedSelected ? '取消全选' : '全选已加载邮件'"
          :aria-label="allLoadedSelected ? '取消全选' : '全选已加载邮件'"
          :aria-pressed="allLoadedSelected"
          :disabled="operating"
          @click="toggleLoadedSelection"
        >全选</button>
        <template v-if="selectedCount">
          <span class="spacer"></span>
          <span class="count">已选 {{ selectedCount }} 封</span>
          <button
            v-if="!isArchiveView && !isDraftsView"
            class="ghost"
            :disabled="operating"
            title="保存到本机并从服务端删除"
            @click="archiveSelected" aria-label="归档"><AppIcon name="archive" /></button>
          <button class="ghost danger" :disabled="operating" @click="requestDelete([...selection])" title="删除" aria-label="删除"><AppIcon name="trash" /></button>
        </template>
        <template v-else>
          <span class="spacer"></span>
          <button
            v-if="canMarkAllSeen"
            class="ghost"
            title="把这个文件夹里的邮件全部标为已读"
            :disabled="operating || loading"
            @click="markAllSeen" aria-label="全部已读"><AppIcon name="check" /></button>
          <button
            v-if="isTrashView"
            class="ghost danger"
            :disabled="operating || !total"
            @click="askClearTrash" title="清空垃圾箱" aria-label="清空垃圾箱"><AppIcon name="trash" /></button>
          <button class="ghost" :disabled="loading || !mailbox" @click="reload" title="刷新" aria-label="刷新"><AppIcon name="refresh" /></button>
        </template>
      </header>

      <div class="list-tools">
        <div class="list-search" title="搜索当前文件夹已加载的邮件">
          <AppIcon name="zoomIn" />
          <input
            ref="searchInput"
            v-model="searchQuery"
            type="search"
            placeholder="搜索发件人或主题"
            aria-label="搜索当前文件夹"
            autocomplete="off"
          />
          <button
            v-if="searchQuery"
            type="button"
            class="search-clear"
            title="清除搜索"
            aria-label="清除搜索"
            @click="searchQuery = ''"
          ><AppIcon name="close" /></button>
        </div>
        <div class="view-toggles">
          <button
            type="button"
            class="tool-toggle"
            :class="{ active: unreadOnly }"
            :aria-pressed="unreadOnly"
            title="只显示有未读邮件的会话"
            @click="unreadOnly = !unreadOnly"
          ><span class="unread-filter-dot" aria-hidden="true"></span>未读</button>
          <button
            type="button"
            class="tool-toggle"
            :title="sortOrder === 'newest' ? '当前最新优先，点击切换为最早优先' : '当前最早优先，点击切换为最新优先'"
            @click="toggleSortOrder"
          ><AppIcon name="history" />{{ sortOrder === 'newest' ? '最新优先' : '最早优先' }}</button>
          <button
            type="button"
            class="tool-toggle density-toggle"
            :title="density === 'standard' ? '切换为紧凑密度' : '切换为标准密度'"
            :aria-label="density === 'standard' ? '切换为紧凑密度' : '切换为标准密度'"
            @click="toggleDensity"
          ><AppIcon name="list" />{{ density === 'standard' ? '标准' : '紧凑' }}</button>
        </div>
      </div>

      <div v-if="error" class="banner error" role="alert">
        <span class="banner-text">{{ error }}</span>
        <button type="button" class="banner-close" title="关闭提示" aria-label="关闭提示" @click="dismissBanner('error')"><AppIcon name="close" /></button>
      </div>
      <div v-else-if="offline" class="banner offline" role="status">
        <span class="banner-text">离线：显示本地缓存，恢复网络后自动刷新</span>
        <button type="button" class="banner-close" title="关闭提示" aria-label="关闭提示" @click="dismissBanner('offline')"><AppIcon name="close" /></button>
      </div>
      <div v-else-if="notice" class="banner notice" role="status">
        <span class="banner-text">{{ notice }}</span>
        <button type="button" class="banner-close" title="关闭提示" aria-label="关闭提示" @click="dismissBanner('notice')"><AppIcon name="close" /></button>
      </div>

      <div
        ref="listWrap"
        class="list-wrap"
        tabindex="0"
        aria-label="邮件列表"
        @scroll.passive="maybeLoadMore"
        @pointerdown="startMailSelection"
        @pointermove="moveMailSelection"
        @pointerup="endMailSelection"
        @pointercancel="endMailSelection"
        @lostpointercapture="endMailSelection"
        @click="onListClick"
      >
        <div v-if="isDraftsView && drafts.length" class="local-drafts">
          <div class="local-drafts-head">
            <span>本地草稿</span>
            <span class="draft-count">{{ drafts.length }}</span>
          </div>
          <ul class="draft-list">
            <li
              v-for="draft in drafts"
              :key="draft.id"
              :data-mail-keys="JSON.stringify([draftKey(draft.id)])"
              :class="{ chosen: selection.has(draftKey(draft.id)) }"
              @click="openDraft(draft)"
            >
              <span class="draft-subject">{{ draft.subject || '(无主题)' }}</span>
              <span v-if="draft.serverUid" class="draft-cloud" title="已保存到服务器草稿箱">☁</span>
              <button class="row-delete" :disabled="operating" title="删除草稿" @click.stop="requestDelete([draftKey(draft.id)])" aria-label="删除草稿"><AppIcon name="trash" /></button>
            </li>
          </ul>
        </div>
        <ul class="msg-list">
          <template v-for="section in conversationSections" :key="section.key">
            <li class="date-group" aria-hidden="true"><span>{{ section.label }}</span></li>
            <li v-for="group in section.groups" :key="group.key" class="thread">
              <div
                class="msg-row"
                :class="{ unread: groupHasUnread(group), active: isCurrentGroup(group), chosen: groupChosen(group), threaded: group.items.length > 1, 'keyboard-active': activeThreadKey === group.key }"
                :data-mail-keys="JSON.stringify(groupKeys(group))"
                :data-thread-key="group.key"
                :title="group.items.length > 1 ? (isExpanded(group.key) ? '这条会话已展开，点开最新一封或点行尾箭头收起' : '展开这条会话并打开最新一封') : ''"
                @click="openGroup(group)"
              >
                <span class="mail-avatar" :style="mailAvatarStyle(latestOf(group).fromName || latestOf(group).from)" aria-hidden="true">
                  {{ mailAvatarInitial(latestOf(group).fromName || latestOf(group).from) }}
                </span>
                <span class="dot" aria-hidden="true"></span>
                <div class="msg-main">
                  <div class="row">
                    <span class="from">{{ latestOf(group).fromName || latestOf(group).from }}</span>
                    <span class="date">{{ shortDate(latestOf(group).date) }}</span>
                  </div>
                  <div class="subject">
                    {{ latestOf(group).subject }}
                    <span v-if="group.items.length > 1" class="thread-count">{{ group.items.length }}</span>
                  </div>
                </div>
                <div class="row-quick">
                  <button
                    v-if="!isArchiveView && latestSelectable(group)"
                    class="row-action"
                    :disabled="operating"
                    :title="latestOf(group).seen ? '标记未读' : '标记已读'"
                    :aria-label="latestOf(group).seen ? '标记未读' : '标记已读'"
                    @click.stop="toggleMessageSeen(latestOf(group))"
                  ><AppIcon name="mail" /></button>
                  <button
                    v-if="groupKeys(group).length"
                    class="row-action row-delete"
                    :disabled="operating"
                    :title="group.items.length > 1 ? '删除当前文件夹中的会话邮件' : '删除邮件'"
                    :aria-label="group.items.length > 1 ? '删除当前文件夹中的会话邮件' : '删除邮件'"
                    @click.stop="requestDelete(groupKeys(group))"
                  ><AppIcon name="trash" /></button>
                </div>
                <button
                  v-if="group.items.length > 1"
                  class="chevron"
                  :class="{ open: isExpanded(group.key) }"
                  :title="isExpanded(group.key) ? '收起会话' : '展开会话（' + group.items.length + ' 封）'"
                  :aria-label="isExpanded(group.key) ? '收起会话' : '展开会话'"
                  :aria-expanded="isExpanded(group.key)"
                  @click.stop="toggleThread(group.key)"
                >›</button>
              </div>
              <ul v-if="group.items.length > 1 && isExpanded(group.key)" class="thread-items">
                <li
                  v-for="item in group.items"
                  :key="itemKeyOf(item)"
                  :class="{ unread: !item.seen, active: isCurrentItem(item), chosen: selection.has(itemKeyOf(item)) }"
                  :data-mail-keys="inCurrentFolder(item) && !staleExtraKeys.has(itemKeyOf(item)) ? JSON.stringify([itemKeyOf(item)]) : '[]'"
                  @click="openMessage(item)"
                >
                  <span class="dot" aria-hidden="true"></span>
                  <div class="msg-main">
                    <div class="row">
                      <span class="from">{{ item.fromName || item.from }}</span>
                      <span class="date">{{ shortDate(item.date) }}</span>
                    </div>
                    <div class="subject">
                      {{ item.subject }}
                      <span v-if="item.mailbox && item.mailbox !== mailbox" class="thread-mailbox">
                        {{ folderLabel(item.mailbox) }}
                      </span>
                    </div>
                  </div>
                  <div class="row-quick">
                    <button
                      v-if="!isArchiveView"
                      class="row-action"
                      :disabled="operating"
                      :title="item.seen ? '标记未读' : '标记已读'"
                      :aria-label="item.seen ? '标记未读' : '标记已读'"
                      @click.stop="toggleMessageSeen(item)"
                    ><AppIcon name="mail" /></button>
                    <button
                      class="row-action row-delete"
                      :disabled="operating"
                      :title="inCurrentFolder(item) ? '删除邮件' : `从「${folderLabel(item.mailbox || mailbox)}」删除邮件`"
                      :aria-label="inCurrentFolder(item) ? '删除邮件' : `从「${folderLabel(item.mailbox || mailbox)}」删除邮件`"
                      @click.stop="requestDelete([itemKeyOf(item)])"
                    ><AppIcon name="trash" /></button>
                  </div>
                </li>
              </ul>
            </li>
          </template>
        </ul>
        <div
          v-if="!displayConversations.length && !loading && !(isDraftsView && drafts.length)"
          class="empty list-empty"
        >
          <template v-if="hasActiveFilters">
            <p>没有符合当前搜索或筛选条件的邮件</p>
            <button class="more" @click="clearListFilters">清除筛选</button>
          </template>
          <p v-else>这里还没有邮件</p>
        </div>
        <p v-if="loading" class="empty">加载中…</p>
        <button
          v-if="pageFailed && messages.length < total"
          class="more"
          :disabled="loading"
          @click="loadMore()"
        >
          重试加载
        </button>
      </div>
    </section>

    <div
      class="splitter"
      title="拖动调整邮件列表宽度"
      @pointerdown.prevent="startResize('list', $event)"
    ></div>

    <!-- 正文（第三列） -->
    <section class="reader-column">
      <header class="mail-header" data-tauri-drag-region="deep">
        <h4>{{ selected ? selected.subject || '(无主题)' : '邮件详情' }}</h4>
        <template v-if="selected">
          <span class="spacer"></span>
          <button class="ghost" title="关闭详情" @click="selected = null" aria-label="关闭详情"><AppIcon name="close" /></button>
        </template>
      </header>

      <p v-if="bodyLoading && !selected" class="empty reader-empty">正在加载邮件…</p>
      <article v-else-if="selected" class="reader">
        <div class="reader-card">
          <h2 class="reader-subject">{{ selected.subject || '(无主题)' }}</h2>
          <div class="sender-card">
            <span class="mail-avatar sender-avatar" :style="mailAvatarStyle(selected.fromName || selected.from)" aria-hidden="true">
              {{ mailAvatarInitial(selected.fromName || selected.from) }}
            </span>
            <div class="sender-main">
              <div class="sender-line">
                <MailAddresses
                  class="meta-from"
                  :value="selected.from"
                  inline
                  :account-id="account?.email || ''"
                />
                <span class="sender-date">{{ selected.date ? friendlyDate(selected.date) : '' }}</span>
              </div>
              <div v-if="selected.to || selected.cc" class="recipient-block">
                <button
                  type="button"
                  class="recipient-toggle"
                  :aria-expanded="recipientsExpanded"
                  @click="recipientsExpanded = !recipientsExpanded"
                >
                  <AppIcon name="chevronRight" :class="{ open: recipientsExpanded }" />
                  {{ recipientsExpanded ? '收起收件人' : '收件人' }}
                </button>
                <MailAddresses
                  v-if="!recipientsExpanded"
                  class="recipient-preview"
                  :value="selected.to || selected.cc"
                  inline
                  :account-id="account?.email || ''"
                />
                <div v-show="recipientsExpanded" class="recipient-details">
                  <div v-if="selected.to" class="meta-row">
                    <span class="meta-label">收件人</span>
                    <MailAddresses :value="selected.to" :account-id="account?.email || ''" />
                  </div>
                  <div v-if="selected.cc" class="meta-row">
                    <span class="meta-label">抄送</span>
                    <MailAddresses :value="selected.cc" :account-id="account?.email || ''" />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
        <div class="reader-actions">
          <div class="action-group">
            <button class="ghost" @click="replyTo(selected)" title="回复" aria-label="回复"><AppIcon name="reply" /><span>回复</span></button>
            <button class="ghost" @click="replyAllTo(selected)" title="回复所有" aria-label="回复所有"><AppIcon name="replyAll" /><span>回复所有</span></button>
            <button class="ghost" @click="forwardOf(selected)" title="转发" aria-label="转发"><AppIcon name="forward" /><span>转发</span></button>
          </div>
          <div class="action-group">
            <template v-if="!readingArchive">
              <button class="ghost" :disabled="operating" @click="toggleSelectedSeen" :title="selectedSeen ? '标记未读' : '标记已读'" :aria-label="selectedSeen ? '标记未读' : '标记已读'"><AppIcon name="mail" /><span>{{ selectedSeen ? '标记未读' : '标记已读' }}</span></button>
              <div class="move-control">
                <select v-model="moveTarget" class="move-select" :disabled="operating" aria-label="移动到文件夹">
                  <option value="" disabled>移动到…</option>
                  <option v-for="folder in moveTargets" :key="folder.name" :value="folder.name">
                    {{ folder.display }}
                  </option>
                </select>
                <button class="ghost" :disabled="operating || !moveTarget" @click="moveSelected" title="移动" aria-label="移动"><AppIcon name="move" /></button>
              </div>
              <button
                v-if="canArchiveSelected"
                class="ghost"
                title="保存到本机并从服务端删除"
                :disabled="operating"
                @click="archiveCurrent" aria-label="归档到本地"><AppIcon name="archive" /><span>归档到本地</span></button>
            </template>
            <button class="ghost danger" :disabled="operating" @click="requestDelete([`${selectedMailbox}:${selected.uid}`])" title="删除" aria-label="删除"><AppIcon name="trash" /><span>删除</span></button>
          </div>
        </div>
        <div
          v-if="selected.calendar"
          class="mail-calendar-note"
          :class="{ error: selected.calendar.action === 'error', link: calendarNote }"
          :role="calendarNote ? 'button' : undefined"
          :tabindex="calendarNote ? 0 : undefined"
          :title="calendarNote ? '查看本地日程' : undefined"
          @click="openCalendarNote"
          @keydown.enter.prevent="openCalendarNote"
          @keydown.space.prevent="openCalendarNote"
        >
          <span class="note-text">{{ selected.calendar.detail }}</span>
          <span v-if="calendarNote" class="note-link">查看日程 ›</span>
        </div>
        <div v-if="selected.attachments.length" class="attach-bar">
          <div
            v-for="attachment in selected.attachments"
            :key="attachment.index"
            class="attach-chip"
          >
            <button
              class="attach-main"
              :title="attachmentHint(attachment)"
              :disabled="attachmentBusy !== null"
              @click="openAttachment(attachment)"
            >
              <AppIcon :name="isImageAttachment(attachment) ? 'image' : 'paperclip'" />
              <span class="attach-name">{{ attachment.name }}</span>
              <span class="attach-size">
                {{ attachmentBusy === attachment.index ? '处理中…' : formatSize(attachment.size) }}
              </span>
            </button>
            <button
              class="attach-save"
              title="另存为…"
              aria-label="保存附件"
              :disabled="attachmentBusy !== null"
              @click="saveAttachment(attachment)"
            >
              <AppIcon name="save" />
            </button>
          </div>
        </div>
        <iframe
          v-if="reader.html"
          ref="mailFrame"
          class="mail-html"
          sandbox="allow-scripts"
          referrerpolicy="no-referrer"
          :srcdoc="reader.html"
        ></iframe>
        <pre v-else class="mail-text"><template v-for="(segment, index) in plainSegments" :key="index"><a
          v-if="segment.href"
          class="plain-link"
          :href="segment.href"
          @click.prevent="openMailLink(segment.href)"
        >{{ segment.text }}</a><template v-else>{{ segment.text }}</template></template></pre>
      </article>
      <p v-else class="empty reader-empty">从左侧列表选择一封邮件查看详情</p>
    </section>

    <!-- 账号设置 -->
    <div v-if="setup.open" class="modal-backdrop" @click.self="setup.open = false">
      <form class="modal mail-setup" @submit.prevent="submitSetup">
        <h3>邮箱账号</h3>
        <p class="hint">
          邮箱与云上越秀共用同一套账号密码，登录云上越秀后自动同步，无需单独填写密码。
        </p>
        <label>
          邮箱
          <input v-model.trim="setup.email" type="email" required placeholder="you@yuexiu-finance.com" />
        </label>
        <div class="signature-field">
          <span class="signature-label">邮件签名</span>
          <SignatureEditor
            :model-value="setup.signature"
            placeholder="例如：&#10;张三&#10;投资部 · 020-12345678"
            @update:model-value="onSignatureChange"
          />
          <p v-if="signatureError" class="hint signature-error">{{ signatureError }}</p>
        </div>
        <p class="hint">
          所见即所得：可直接排版文字、插入图片。图片支持粘贴或拖进来，保存在本机，自动加在邮件正文末尾；回复/转发时加在引用内容之前。
        </p>
        <label>
          「已删除」保留天数
          <input v-model.number="setup.trashRetentionDays" type="number" min="1" max="36500" step="1" required />
        </label>
        <p class="hint">从本机首次同步到邮件已在「已删除」时起算，到期后在同步时永久删除。</p>
        <details class="advanced">
          <summary>服务器设置</summary>
          <div class="grid-2">
            <label>
              服务器
              <input v-model.trim="setup.host" required />
            </label>
            <label>
              IMAP 端口
              <input v-model.number="setup.imapPort" type="number" min="1" max="65535" required />
            </label>
            <label>
              SMTP 端口
              <input v-model.number="setup.smtpPort" type="number" min="1" max="65535" required />
            </label>
          </div>
        </details>
        <div class="actions">
          <button type="button" class="ghost" @click="setup.open = false" title="取消" aria-label="取消"><AppIcon name="close" /></button>
          <button type="submit" class="primary" :disabled="busy">
            <AppIcon name="link" /> {{ busy ? '连接中…' : '连接' }}
          </button>
        </div>
      </form>
    </div>

    <!-- 写信在独立窗口里进行（ComposeView），这里只负责组装预填内容 -->

    <!-- 转发带附件的邮件：先让用户选择是否一起转发附件 -->
    <div v-if="forwardDialog" class="modal-backdrop" @click.self="closeForwardDialog">
      <div class="modal forward-choice" role="dialog" aria-modal="true" aria-labelledby="forward-choice-title">
        <h3 id="forward-choice-title">转发附件</h3>
        <p class="hint">原邮件有 {{ forwardDialog.attachments.length }} 个附件，是否一起转发？</p>
        <ul class="forward-attach-list">
          <li v-for="attachment in forwardDialog.attachments" :key="attachment.index">
            <AppIcon :name="isImageAttachment(attachment) ? 'image' : 'paperclip'" />
            <span class="attach-name">{{ attachment.name }}</span>
            <span class="attach-size">{{ formatSize(attachment.size) }}</span>
          </li>
        </ul>
        <p v-if="forwardError" class="hint forward-error" role="alert">{{ forwardError }}</p>
        <div class="actions">
          <button type="button" class="ghost" :disabled="forwardBusy" @click="closeForwardDialog">取消</button>
          <button type="button" class="ghost" :disabled="forwardBusy" @click="confirmForward(false)">不转发附件</button>
          <button type="button" class="primary" :disabled="forwardBusy" @click="confirmForward(true)">
            {{ forwardBusy ? '正在准备附件…' : '转发附件' }}
          </button>
        </div>
      </div>
    </div>

    <MailFoldersDialog
      :open="folderDialog.open"
      :account="account"
      :folders="folders"
      @close="folderDialog.open = false"
      @updated="onFoldersUpdated"
    />

    <MailRulesDialog
      :open="rulesDialog.open"
      :account="account"
      :folders="folders"
      @close="rulesDialog.open = false"
      @replayed="onRulesReplayed"
    />

    <!-- 邮件正文里的链接：原生右键菜单的“打开链接”在沙箱 iframe 里不生效，用自绘菜单兜住 -->
    <div
      v-if="linkMenu.open"
      class="menu-mask"
      @click="closeLinkMenu"
      @contextmenu.prevent="closeLinkMenu"
    ></div>
    <div
      v-if="linkMenu.open"
      class="link-menu"
      :style="{ left: `${linkMenu.x}px`, top: `${linkMenu.y}px` }"
    >
      <button @click="openLinkMenuTarget">在浏览器中打开</button>
      <button @click="copyLinkMenuTarget">复制链接</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { save } from '@tauri-apps/plugin-dialog'
import { openUrl } from '@tauri-apps/plugin-opener'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import SideNav from '../components/SideNav.vue'
import SignatureEditor from '../components/SignatureEditor.vue'
import MailAddresses from '../components/MailAddresses.vue'
import MailFoldersDialog from '../components/MailFoldersDialog.vue'
import MailRulesDialog from '../components/MailRulesDialog.vue'
import {
  MAIL_DEFAULTS,
  deriveMailAccount,
  loadAccount,
  mailArchive,
  mailArchiveAttachment,
  mailArchiveAttachmentExport,
  mailArchiveAttachmentOpen,
  mailArchiveAttachmentPreview,
  mailArchiveBody,
  mailArchiveDelete,
  mailArchivePage,
  mailAttachmentExport,
  mailAttachmentOpen,
  mailAttachmentPreview,
  mailAttachmentSave,
  mailBody,
  mailCachedBody,
  mailCachedPage,
  mailClearTrash,
  mailDeleteMany,
  mailDraftDelete,
  mailDraftDiscard,
  mailDrafts,
  mailFolders,
  mailList,
  mailMarkAllSeen,
  mailMarkSeen,
  mailMove,
  mailOutbox,
  mailOutboxRemove,
  mailOutboxSend,
  mailSetSeen,
  mailSync,
  mailThread,
  mailVerify,
  loadSignatureHtml,
  loadTrashRetentionDays,
  pickInbox,
  saveAccount,
  saveSignatureHtml,
  saveTrashRetentionDays,
  type MailAccount,
  type MailAttachment,
  type MailBody,
  type MailDraft,
  type MailFolder,
  type MailSummary,
  type OutboxItem,
} from '../services/mail'
import { sanitizeMailHtml, textToHtml } from '../services/mailHtml'
import { openImagePreviewWindow } from '../services/previewWindow'
import {
  MAIL_LINK_SOURCE,
  prepareReaderHtml,
  type MailLinkMessage,
} from '../services/mailReader'
import {
  MAIL_FOLDER_WIDTH_DEFAULT,
  MAIL_LIST_WIDTH_DEFAULT,
  groupConversationsByDate,
  mailAvatarInitial,
  mailAvatarStyle,
  mailFolderIcon,
  readMailDensity,
  readMailSortOrder,
  readMailWidth,
  saveMailDensity,
  saveMailSortOrder,
  saveMailWidth,
  viewConversations,
  type MailDensity,
  type MailSortOrder,
  type MailThread,
} from '../services/mailView'
import { loadCreds } from '../services/credentials'
import { splitAddressList } from '../services/mailAddressBook'
import { splitTextLinks } from '../services/im/autolink'
import {
  COMPOSE_RESULT_EVENT,
  openComposeWindow,
  type ComposeResult,
  type ComposeSeed,
} from '../services/composeWindow'
import {
  mailAutoReplayRevision,
  refreshMailUnread,
  setMailInboxActive,
  startMailBadge,
  unreadOf,
} from '../stores/mailUnread'

const route = useRoute()
const router = useRouter()
/** 虚拟文件夹：本地归档（不在 IMAP 里，服务端已删除）。 */
const LOCAL_ARCHIVE = '__local_archive__'
const layoutEl = ref<HTMLElement | null>(null)
/** 三列布局的列宽（像素），由分隔条拖动调整并持久化。 */
const folderWidth = ref(MAIL_FOLDER_WIDTH_DEFAULT)
const listWidth = ref(MAIL_LIST_WIDTH_DEFAULT)
/** 拖动分隔条期间禁用正文 iframe 的指针事件，否则指针进入 iframe 后收不到移动事件。 */
const resizing = ref(false)
const account = ref<MailAccount | null>(loadAccount())
/** 当前账号的自定义签名（HTML，可带图片），写信/回复时拼进正文。 */
const signature = ref(loadSignatureHtml(account.value?.email ?? ''))
/** 签名保存失败提示（localStorage 配额满等）。 */
const signatureError = ref('')
const folders = ref<MailFolder[]>([])
const mailbox = ref('')
const messages = ref<MailSummary[]>([])
const total = ref(0)
/** 本地归档总数（侧栏徽标用，进过一次归档后保留）。 */
const archiveBadge = ref(0)
const isArchiveView = computed(() => mailbox.value === LOCAL_ARCHIVE)
const folderDialog = reactive({ open: false })
const rulesDialog = reactive({ open: false })
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const notice = ref('')
/** 当前提示是否来自「规则处理」：轮询时只允许覆盖它，不动用户动作的提示。 */
let ruleNotice = ''
const selected = ref<MailBody | null>(null)
const recipientsExpanded = ref(false)
/** 当前正文所在文件夹（跨文件夹会话里的邮件不一定等于 `mailbox`）。 */
const selectedMailbox = ref('')
/** 正文来自本地归档：不能移动/改已读/再归档，删除也不是删服务端。 */
const readingArchive = computed(() => selectedMailbox.value === LOCAL_ARCHIVE)
/** 当前文件夹能不能一键已读（草稿箱和本地归档不需要）。 */
const canMarkAllSeen = computed(
  () => Boolean(mailbox.value) && !isDraftsView.value && !isArchiveView.value,
)
/** 当前正文能不能归档（草稿归档没意义）。 */
const canArchiveSelected = computed(
  () => Boolean(selected.value) && !readingArchive.value && !isDraftsView.value,
)
/** 当前正文的已读状态（`MailBody` 不带 flags，打开时记下）。 */
const selectedSeen = ref(true)
/** 邮件正文 iframe：正文是外部 HTML，靠沙箱隔离；链接点击由正文里的桥脚本回传。 */
const mailFrame = ref<HTMLIFrameElement | null>(null)
/** 读信正文：净化后的 HTML + 本次渲染的 postMessage token。 */
const reader = ref({ html: '', token: '' })
/** 纯文本正文的链接分段：URL 在 `<pre>` 里也直接可点。 */
const plainSegments = computed(() => splitTextLinks(selected.value?.text || '（无正文）'))
/** 正文链接的右键菜单（原生菜单的打开动作在沙箱 iframe 里不生效）。 */
const linkMenu = reactive({ open: false, x: 0, y: 0, href: '' })
/** 会议邀请提示里能跳转的本地日程；只有已回写/已导入/本地已有的动作才有对应事件。 */
const calendarNote = computed(() => {
  const note = selected.value?.calendar
  if (!note) return null
  if (!['applied', 'imported', 'existing'].includes(note.action)) return null
  if (!note.href && !note.uid) return null
  return note
})

/** 点提示条跳到日历页并选中对应事件（与全局搜索共用 `/calendar?event=` 深链）。 */
function openCalendarNote(): void {
  const note = calendarNote.value
  if (!note) return
  const query: Record<string, string> = { start: String(note.startAt || 0) }
  // 旧缓存没有 href 时按 UID 兜底；日历页也支持按 uid 匹配。
  const href = note.href || (note.uid ? `imip:${note.uid}` : '')
  if (href) query.event = href
  if (note.uid) query.uid = note.uid
  // iMIP 临时副本不在任何真实日历集合里，传了反而会让日历页切不到集合。
  if (note.collection && !note.collection.startsWith('imip:')) {
    query.collection = note.collection
  }
  void router.push({ path: '/calendar', query })
}
/** 移动目标与操作互斥标记。 */
const moveTarget = ref('')
const operating = ref(false)
/** 正文请求序号：连点两封时丢弃先返回的结果。 */
let bodySeq = 0
/**
 * 正文正在加载的邮件（`mailbox:uid`）。它和 `loading` 分开维护：
 * 同步列表、刷新未读等操作也会改 `loading`，不能拿它当「正文是否在加载」。
 */
let pendingBodyKey = ''
/** 离线：同步失败但缓存里有内容时只读展示。 */
const offline = ref(false)
const drafts = ref<MailDraft[]>([])
/** 离线发件队列（发送失败后手动存入）。 */
const outbox = ref<OutboxItem[]>([])
const outboxBusy = ref('')
/** 全局搜索定位到待发送条目时临时高亮。 */
const outboxFocus = ref('')
/** 列表多选：值是 `mailbox:uid`。 */
const selection = ref<Set<string>>(new Set())
/** 写信窗口的错误由窗口自己展示，主面板只保留自己的提示。 */
let pollTimer: ReturnType<typeof setInterval> | undefined
/** 写信窗口回传结果的事件解绑函数。 */
let unlistenCompose: UnlistenFn | undefined

const setup = reactive({
  open: false,
  email: account.value?.email ?? '',
  username: account.value?.username ?? '',
  host: account.value?.host ?? MAIL_DEFAULTS.host,
  imapPort: account.value?.imapPort ?? MAIL_DEFAULTS.imapPort,
  smtpPort: account.value?.smtpPort ?? MAIL_DEFAULTS.smtpPort,
  signature: signature.value,
  trashRetentionDays: loadTrashRetentionDays(account.value?.email ?? ''),
})

const PAGE_SIZE = 50
const listWrap = ref<HTMLElement | null>(null)
const searchInput = ref<HTMLInputElement | null>(null)
const pageFailed = ref(false)
const searchQuery = ref('')
const unreadOnly = ref(false)
const sortOrder = ref<MailSortOrder>('newest')
const density = ref<MailDensity>('standard')
const activeThreadKey = ref('')

const currentFolderLabel = computed(() => {
  if (isArchiveView.value) return '本地归档'
  const folder = folders.value.find((item) => item.name === mailbox.value)
  return folder?.display || '邮件'
})

/**
 * 列表按会话聚合。三组键任一相同即视为同一会话：
 * - `m:` Message-ID 根（References/In-Reply-To/自身 id）；
 * - `ti:` Exchange `Thread-Index` 前 22 位（转发会继承原会话）；
 * - `subj:` 去掉 Re:/Fwd:/答复:/转发: 后的主题，仅当页内存在无引用链的转发时启用，
 *   避免把同名的独立会话盲目合并。
 */
const conversations = computed<MailThread[]>(() => {
  // 页内邮件 + 按会话键从缓存里补齐的其它页/其它文件夹邮件，按 mailbox + uid 去重。
  const seen = new Set<string>(messages.value.map(itemKeyOf))
  const items: MailSummary[] = [...messages.value]
  for (const item of extraMessages.value) {
    const key = itemKeyOf(item)
    if (seen.has(key)) continue
    seen.add(key)
    items.push(item)
  }
  const parent = new Map<string, string>()

  const ensure = (key: string) => {
    if (!parent.has(key)) parent.set(key, key)
    return key
  }
  const find = (key: string): string => {
    let root = ensure(key)
    while (parent.get(root) !== root) root = parent.get(root) as string
    // 路径压缩，长链也只走一次。
    let cursor = key
    while (parent.get(cursor) !== root) {
      const next = parent.get(cursor) as string
      parent.set(cursor, root)
      cursor = next
    }
    return root
  }
  const union = (a: string, b: string) => {
    const rootA = find(a)
    const rootB = find(b)
    if (rootA !== rootB) parent.set(rootA, rootB)
  }

  // 只有页内确实出现「无引用链的转发」时，才把该主题纳入合并，收敛误并范围。
  const subjectBases = new Set<string>()
  for (const item of items) {
    if (item.threaded || item.threadIndex) continue
    const base = baseSubject(item.subject)
    if (base !== item.subject.trim()) subjectBases.add(base)
  }

  // 先算好每封邮件的键并合并（两趟：合并完再分组，避免中途换了根导致重复组）。
  const keysOf: string[][] = []
  for (const item of items) {
    const keys: string[] = []
    if (item.threadId) keys.push(`m:${item.threadId}`)
    if (item.threadIndex) keys.push(`ti:${item.threadIndex}`)
    if (subjectBases.has(baseSubject(item.subject))) keys.push(`subj:${baseSubject(item.subject)}`)
    if (!keys.length) keys.push(`uid:${itemKeyOf(item)}`)
    for (let index = 1; index < keys.length; index += 1) union(keys[0], keys[index])
    keysOf.push(keys)
  }

  const grouped = new Map<string, MailThread>()
  items.forEach((item, index) => {
    const root = find(keysOf[index][0])
    const group = grouped.get(root) ?? { key: root, items: [] }
    group.items.push(item)
    grouped.set(root, group)
  })

  // 合并了跨页/跨文件夹邮件后，条数徽标反映的是本地缓存里能看到的整条会话。
  const result = [...grouped.values()]
  for (const group of result) group.items.sort(byNewest)
  result.sort((a, b) => compareNewest(a.items[0], b.items[0]))
  return result
})

/** 邮件在列表里的唯一键：uid 只在单个文件夹内唯一。 */
function itemKeyOf(item: MailSummary): string {
  return `${item.mailbox || mailbox.value}:${item.uid}`
}

/**
 * 只作为当前会话补齐全集、自身没有任何会话链的条目。
 *
 * 这类条目代表「同会话里更早/更旧」的邮件，它们若还挂在列表上，会把最新那封
 * 一起拖进折叠的会话行，用户点开的是会话而不是那封邮件。有消息号或
 * Thread-Index 的补齐条目代表完整会话的另一段，不做剔除。
 */
const staleExtraKeys = computed(() => {
  const stale = new Set<string>()
  for (const item of extraMessages.value) {
    if (item.threadId || item.threadIndex) continue
    stale.add(itemKeyOf(item))
  }
  return stale
})

/** 列表里高亮当前打开的那封（会话成员里命中即整条会话高亮）。 */
function isCurrentItem(item: MailSummary): boolean {
  return (
    Boolean(selected.value) &&
    item.uid === selected.value?.uid &&
    (item.mailbox || mailbox.value) === selectedMailbox.value
  )
}

function isCurrentGroup(group: MailThread): boolean {
  return group.items.some(isCurrentItem)
}

/** 折叠的会话行能不能顺带打开「最新一封」：最新的一封必须是能正常打开、能选中的邮件。 */
function latestSelectable(group: MailThread): boolean {
  const latest = group.items[0]
  if (!latest) return false
  if (staleExtraKeys.value.has(itemKeyOf(latest))) return false
  // 最新一封不在当前文件夹时不能拿它当会话行去打开，否则正文的「标记/移动/归档」会落到别的文件夹上。
  return inCurrentFolder(latest)
}

/** 当前文件夹是不是「草稿箱」。 */
const draftsFolder = computed(
  () =>
    folders.value.find((folder) =>
      folder.attributes.some((item) => item.toLowerCase().includes('drafts')),
    ) ?? folders.value.find((folder) => folder.display === '草稿箱'),
)

const isDraftsView = computed(
  () => Boolean(draftsFolder.value && draftsFolder.value.name === mailbox.value),
)

/** 当前文件夹是不是「已删除」。 */
const isTrashView = computed(() => {
  const folder = folders.value.find((item) => item.name === mailbox.value)
  return folder ? isTrashFolder(folder) : false
})

/** 草稿箱里把已同步到服务器的本地草稿行与 IMAP 副本去重，避免一封显示两次。 */
const baseDisplayConversations = computed<MailThread[]>(() => {
  if (!isDraftsView.value) return conversations.value
  const synced = new Set(
    drafts.value
      .filter((draft) => draft.serverMailbox === mailbox.value && (draft.serverUid ?? 0) > 0)
      .map((draft) => draft.serverUid as number),
  )
  if (!synced.size) return conversations.value
  return conversations.value
    .map((group) => ({
      ...group,
      items: group.items.filter(
        (item) => !((item.mailbox || mailbox.value) === mailbox.value && synced.has(item.uid)),
      ),
    }))
    .filter((group) => group.items.length > 0)
})

/** 搜索、未读筛选和排序只作用于展示副本，原始邮件与相关会话回查保持不变。 */
const displayConversations = computed<MailThread[]>(() =>
  viewConversations(
    baseDisplayConversations.value,
    searchQuery.value,
    unreadOnly.value,
    sortOrder.value,
  ),
)
const conversationSections = computed(() => groupConversationsByDate(displayConversations.value))
const hasActiveFilters = computed(() => Boolean(searchQuery.value.trim()) || unreadOnly.value)

function clearListFilters() {
  searchQuery.value = ''
  unreadOnly.value = false
}

function toggleSortOrder() {
  sortOrder.value = sortOrder.value === 'newest' ? 'oldest' : 'newest'
  saveMailSortOrder(mailbox.value, sortOrder.value)
}

function toggleDensity() {
  density.value = density.value === 'standard' ? 'compact' : 'standard'
  saveMailDensity(density.value)
}

const selectedCount = computed(() => selection.value.size)
const loadedKeys = computed(() => isDraftsView.value ? [] : messages.value.map(itemKeyOf))
const allLoadedSelected = computed(() =>
  loadedKeys.value.length > 0 && loadedKeys.value.every((key) => selection.value.has(key)),
)

function toggleLoadedSelection() {
  if (allLoadedSelected.value) clearSelection()
  else selection.value = new Set(loadedKeys.value)
}

/** 跨文件夹补齐的同会话邮件可以阅读，批量操作只作用于当前文件夹。 */
function inCurrentFolder(item: MailSummary): boolean {
  return (item.mailbox || mailbox.value) === mailbox.value
}

function groupKeys(group: MailThread): string[] {
  return group.items.filter(inCurrentFolder).map(itemKeyOf)
}

function groupChosen(group: MailThread): boolean {
  const keys = groupKeys(group)
  return keys.length > 0 && keys.every((key) => selection.value.has(key))
}

function draftKey(id: string): string {
  return `draft:${id}`
}

let mailDrag: { pointer: number; anchor: HTMLElement; x: number; y: number } | undefined
let draggedMail = false
let mailSelectionAnchor: HTMLElement | null = null
/** 拖选经过的会话行：松开时只保留这一行里的邮件，不会被「排他选中」覆盖成下方一行。 */
let dragPointer: { keys: string[]; mapKeys: string[] } = { keys: [], mapKeys: [] }

function startMailSelection(event: PointerEvent) {
  draggedMail = false
  dragPointer = { keys: [], mapKeys: [] }
  if (event.button !== 0 || event.pointerType !== 'mouse' || operating.value) return
  if (!(event.target instanceof Element) || event.target.closest('button')) return
  const anchor = event.target.closest<HTMLElement>('[data-mail-keys]')
  if (!anchor || !rowMailKeys(anchor).length) return
  listWrap.value?.focus({ preventScroll: true })
  if (event.shiftKey || event.metaKey) return
  mailDrag = { pointer: event.pointerId, anchor, x: event.clientX, y: event.clientY }
  anchor.setPointerCapture(event.pointerId)
}

function moveMailSelection(event: PointerEvent) {
  if (!mailDrag || mailDrag.pointer !== event.pointerId || !listWrap.value) return
  if (!draggedMail && Math.hypot(event.clientX - mailDrag.x, event.clientY - mailDrag.y) < 5) return
  draggedMail = true
  const rows = [...listWrap.value.querySelectorAll<HTMLElement>('[data-mail-keys]')]
  const from = rows.indexOf(mailDrag.anchor)
  if (from < 0) return
  mailSelectionAnchor = mailDrag.anchor
  const to = rows.findIndex((row) => event.clientY < row.getBoundingClientRect().bottom)
  const end = to < 0 ? rows.length - 1 : to
  const hit = rows.slice(Math.min(from, end), Math.max(from, end) + 1)
  dragPointer = {
    keys: hit.flatMap(rowMailKeys),
    mapKeys: [...new Set(hit.map((row) => (row.dataset.mailKeys ?? '').trim()))],
  }
  selection.value = new Set(dragPointer.keys)
}

function rowMailKeys(row: HTMLElement): string[] {
  return JSON.parse(row.dataset.mailKeys ?? '[]') as string[]
}

function endMailSelection(event: PointerEvent) {
  if (mailDrag?.pointer === event.pointerId) mailDrag = undefined
}

/**
 * 列表内点击只做两件事，**绝不拦事件**：
 * - 落在行上：同步单选（Shift/Cmd 仍交给行自己的逻辑前先算好，行上的 @click 随后照常打开邮件）；
 * - 落在空白处：清空选择。
 * 拖选松手后的那一下 click 只负责把拖选结果留在 selection 里。
 */
function onListClick(event: MouseEvent) {
  const row = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-mail-keys]') : null
  if (draggedMail) {
    // 拖选结束时浏览器还会补一个 click；这里不改选，避免覆盖拖选范围。
    draggedMail = false
    if (row) return
  }
  if (event.target instanceof Element && event.target.closest('button')) return
  if (event.shiftKey || event.metaKey) {
    if (!row) return
    const keys = rowMailKeys(row)
    if (!keys.length || operating.value) return
    if (event.shiftKey) {
      const rows = [...(listWrap.value?.querySelectorAll<HTMLElement>('[data-mail-keys]') ?? [])]
      const end = rows.indexOf(row)
      const start = mailSelectionAnchor ? rows.indexOf(mailSelectionAnchor) : -1
      const anchor = start < 0 ? end : start
      const range = rows.slice(Math.min(anchor, end), Math.max(anchor, end) + 1).flatMap(rowMailKeys)
      selection.value = new Set(event.metaKey ? [...selection.value, ...range] : range)
      if (start < 0) mailSelectionAnchor = row
    } else {
      const next = new Set(selection.value)
      const remove = keys.every((key) => next.has(key))
      for (const key of keys) {
        if (remove) next.delete(key)
        else next.add(key)
      }
      selection.value = next
      mailSelectionAnchor = row
    }
    return
  }
  // 普通点击：行上单选该行，空白处清空。行自身的 @click（打开邮件/展开会话）照常执行。
  mailSelectionAnchor = row
  selection.value = new Set(row ? rowMailKeys(row) : [])
}

function onListKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
  if (setup.open || folderDialog.open || rulesDialog.open || linkMenu.open) return
  if (
    event.target instanceof Element &&
    event.target.closest('input, textarea, select, button, [contenteditable], [role="dialog"]')
  ) return

  const key = event.key.toLowerCase()
  if (key === 'delete' || key === 'backspace') {
    if (!selection.value.size || operating.value) return
    event.preventDefault()
    if (!event.repeat) requestDelete([...selection.value])
    return
  }
  if (key === 'escape') {
    if (!selection.value.size && !selected.value) return
    event.preventDefault()
    if (selection.value.size) clearSelection()
    else selected.value = null
    return
  }
  if (key === '/') {
    event.preventDefault()
    searchInput.value?.focus()
    searchInput.value?.select()
    return
  }
  const groups = displayConversations.value
  if (!groups.length) return
  const currentIndex = groups.findIndex(
    (group) => group.key === activeThreadKey.value || isCurrentGroup(group),
  )
  const openAt = (index: number) => {
    const group = groups[index]
    if (group) openKeyboardGroup(group)
  }
  if (key === 'arrowdown' || key === 'j' || key === 'arrowup' || key === 'k') {
    event.preventDefault()
    const forward = key === 'arrowdown' || key === 'j'
    const nextIndex = currentIndex < 0
      ? (forward ? 0 : groups.length - 1)
      : Math.max(0, Math.min(groups.length - 1, currentIndex + (forward ? 1 : -1)))
    openAt(nextIndex)
    return
  }
  if (key === 'enter') {
    event.preventDefault()
    if (!event.repeat) openAt(currentIndex < 0 ? 0 : currentIndex)
    return
  }
  if (key === 'u') {
    event.preventDefault()
    if (event.repeat || currentIndex < 0) return
    const group = groups[currentIndex]
    if (group && !isArchiveView.value) void toggleMessageSeen(latestOf(group))
  }
}

function openKeyboardGroup(group: MailThread) {
  activeThreadKey.value = group.key
  openGroup(group)
  void nextTick(() => {
    const row = [...(listWrap.value?.querySelectorAll<HTMLElement>('.msg-row[data-thread-key]') ?? [])]
      .find((item) => item.dataset.threadKey === group.key)
    row?.scrollIntoView({ block: 'nearest' })
  })
}

function clearSelection() {
  mailSelectionAnchor = null
  mailDrag = undefined
  selection.value = new Set()
}

function isTrashFolder(folder: MailFolder): boolean {
  return (
    folder.attributes.some((item) => item.toLowerCase().includes('trash')) ||
    ['trash', 'deleted items', 'deleted messages', '已删除', '已删除邮件', '垃圾箱'].includes(
      folder.display.trim().toLowerCase(),
    )
  )
}

/** 跨文件夹时 uid 不可比，按日期排序，缺失日期回落到 uid。 */
function compareNewest(a: MailSummary, b: MailSummary): number {
  const left = a.date ? Date.parse(a.date) : 0
  const right = b.date ? Date.parse(b.date) : 0
  if (left !== right) return right - left
  return b.uid - a.uid
}

function byNewest(a: MailSummary, b: MailSummary): number {
  return compareNewest(a, b)
}

const THREAD_PREFIX = /^\s*(?:(?:re|fw|fwd|答复|回复|转发)\s*[:：]\s*)+/i

/** 去掉一或多层 Re:/Fwd:/答复:/转发: 前缀。 */
function baseSubject(subject: string): string {
  const trimmed = subject.trim()
  let value = trimmed
  let previous = ''
  while (value !== previous) {
    previous = value
    value = value.replace(THREAD_PREFIX, '')
  }
  const result = value.trim()
  return result || trimmed
}

const expandedThreads = ref<Set<string>>(new Set())
/** 按当前页邮件的会话键从本地缓存补齐的其它页/其它文件夹邮件。 */
const extraMessages = ref<MailSummary[]>([])
/** 回查请求序号：切换文件夹后旧请求的结果必须丢弃。 */
let threadRequest = 0
/** 同步请求序号：切文件夹或又发起一轮刷新后，旧结果直接丢弃。 */
let refreshSeq = 0

function isExpanded(key: string): boolean {
  return expandedThreads.value.has(key)
}

function toggleThread(key: string) {
  const next = new Set(expandedThreads.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  expandedThreads.value = next
}

/**
 * 点击会话行：
 * - 单封邮件：直接打开；
 * - 会话且未展开：展开并打开最新那一封（省一次点击）；
 * - 会话且已展开：按最新那一封打开（内层列表里能逐封点开），**不再收起**——
 *   收起交给行尾箭头或双击，否则点一下最新一封会被整体折叠，看起来像"打不开"。
 */
function openGroup(group: MailThread) {
  activeThreadKey.value = group.key
  if (group.items.length === 1) {
    void openMessage(group.items[0])
    return
  }
  if (!isExpanded(group.key)) toggleThread(group.key)
  const latest = latestOf(group)
  if (latestSelectable(group) && !isCurrentItem(latest)) void openMessage(latest)
}

/**
 * 用当前页的会话键回查本地缓存：同一会话在更早的页、或「已发送」等其它文件夹的邮件。
 * 只查本地库；没同步过的文件夹自然查不到，下一次翻页/刷新会再查一遍。
 */
async function loadRelatedThreads() {
  const request = ++threadRequest
  if (!account.value || !messages.value.length || isArchiveView.value) {
    extraMessages.value = []
    return
  }
  const threadIds = [...new Set(messages.value.map((item) => item.threadId).filter(Boolean))] as string[]
  const threadIndexes = [
    ...new Set(messages.value.map((item) => item.threadIndex).filter(Boolean)),
  ] as string[]
  if (!threadIds.length && !threadIndexes.length) {
    extraMessages.value = []
    return
  }
  try {
    const rows = await mailThread(account.value.email, threadIds, threadIndexes)
    if (request !== threadRequest) return
    // 补齐只用于展示会话全貌；本地已不存在的条目再挂着会让最新那封被折叠进会话里。
    extraMessages.value = rows
      .map((row) => ({ ...row.message, mailbox: row.mailbox }))
      .filter((item) => !staleExtraKeys.value.has(itemKeyOf(item)))
  } catch {
    // 查询失败维持页内聚合，不打断列表
  }
}

/** 文件夹显示名：没加载过文件夹列表时退回原始名。 */
function folderLabel(name: string): string {
  return folders.value.find((folder) => folder.name === name)?.display || name
}

function latestOf(group: MailThread): MailSummary {
  return group.items[0]
}

function groupHasUnread(group: MailThread): boolean {
  return group.items.some((item) => !item.seen)
}

function messageOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.message
  return String(value)
}

/** 布局常量：与 `.mail-layout` 的栅格保持一致。 */
const NAV_WIDTH = 56
const SPLITTER_WIDTH = 6
const FOLDER_MIN = 160
const FOLDER_MAX = 420
const LIST_MIN = 280
const READER_MIN = 320

/**
 * 拖动分隔条调整列宽。`folder` 调第一列（文件夹），`list` 调第二列（邮件列表），
 * 拖到最右时给正文列留出最小宽度，避免第三列被挤没。
 */
function startResize(kind: 'folder' | 'list', event: PointerEvent) {
  if (event.button !== 0) return
  // 捕获指针：拖出窗口或拖进正文 iframe 时仍能收到 pointermove/pointerup。
  const handle = event.currentTarget as HTMLElement | null
  try {
    handle?.setPointerCapture(event.pointerId)
  } catch {
    // 指针已失效时忽略，后面的 window 监听仍能完成本次拖动
  }
  const startX = event.clientX
  const startWidth = kind === 'folder' ? folderWidth.value : listWidth.value
  const rootWidth = layoutEl.value?.clientWidth ?? window.innerWidth
  const move = (e: PointerEvent) => {
    const delta = e.clientX - startX
    if (kind === 'folder') {
      const max = Math.max(
        FOLDER_MIN,
        Math.min(FOLDER_MAX, rootWidth - NAV_WIDTH - SPLITTER_WIDTH * 2 - listWidth.value - READER_MIN),
      )
      folderWidth.value = Math.round(Math.min(Math.max(startWidth + delta, FOLDER_MIN), max))
      return
    }
    const max = Math.max(
      LIST_MIN,
      rootWidth - NAV_WIDTH - SPLITTER_WIDTH * 2 - folderWidth.value - READER_MIN,
    )
    listWidth.value = Math.round(Math.min(Math.max(startWidth + delta, LIST_MIN), max))
  }
  const end = () => {
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', end)
    window.removeEventListener('pointercancel', end)
    resizing.value = false
    saveMailWidth(
      kind === 'folder' ? 'yx.mail.view.folderWidth' : 'yx.mail.view.listWidth',
      kind === 'folder' ? folderWidth.value : listWidth.value,
    )
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', end)
  window.addEventListener('pointercancel', end)
  resizing.value = true
  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
}

function clearTips() {
  error.value = ''
  notice.value = ''
  ruleNotice = ''
}

/** 列表顶部提示（错误/离线/通知）的关闭与自动关闭。 */
function dismissBanner(kind: 'error' | 'offline' | 'notice') {
  if (kind === 'error') error.value = ''
  else if (kind === 'offline') offline.value = false
  else {
    notice.value = ''
    ruleNotice = ''
  }
}

const BANNER_NOTICE_AUTO_CLOSE_MS = 5000
const BANNER_STATE_AUTO_CLOSE_MS = 8000
let bannerTimer: ReturnType<typeof setTimeout> | undefined
watch([error, offline, notice], ([err, off, note]) => {
  if (bannerTimer) clearTimeout(bannerTimer)
  bannerTimer = undefined
  const kind = err ? 'error' : off ? 'offline' : note ? 'notice' : ''
  if (!kind) return
  const delay = kind === 'notice' ? BANNER_NOTICE_AUTO_CLOSE_MS : BANNER_STATE_AUTO_CLOSE_MS
  bannerTimer = setTimeout(() => {
    bannerTimer = undefined
    dismissBanner(kind)
  }, delay)
})

/** 文件夹列表缓存：首屏先用上次的列表画侧栏，IMAP 校验/同步放后台。 */
function folderCacheKey(email: string): string {
  return `yx.mail.folders.${email.toLowerCase()}`
}

function loadFolderCache(): MailFolder[] {
  const email = account.value?.email
  if (!email) return []
  try {
    const raw = localStorage.getItem(folderCacheKey(email))
    const list = raw ? (JSON.parse(raw) as MailFolder[]) : []
    return Array.isArray(list) ? list.filter((item) => Boolean(item?.name)) : []
  } catch {
    return []
  }
}

function saveFolderCache(list: MailFolder[]) {
  const email = account.value?.email
  if (!email || !list.length) return
  try {
    localStorage.setItem(folderCacheKey(email), JSON.stringify(list))
  } catch {
    // 本地存储配额满时忽略：下次连接仍会从 IMAP 取
  }
}

/** 上次停留的文件夹（本地归档也算）。 */
function savedMailbox(): string {
  const email = account.value?.email
  if (!email) return ''
  return localStorage.getItem(`yx.mail.mailbox.${email.toLowerCase()}`) || ''
}

/** 签名边输入边存本机；大图签名写入较慢，先防抖 300ms。 */
let signatureSaveTimer: ReturnType<typeof setTimeout> | undefined

function persistSignature(html: string) {
  signatureError.value = ''
  try {
    saveSignatureHtml(setup.email.trim() || account.value?.email || '', html)
  } catch {
    signatureError.value = '签名保存失败：图片可能太大，换一张更小的图片再试。'
  }
}

function onSignatureChange(html: string) {
  setup.signature = html
  signature.value = html
  if (signatureSaveTimer) clearTimeout(signatureSaveTimer)
  signatureSaveTimer = setTimeout(() => {
    signatureSaveTimer = undefined
    persistSignature(html)
  }, 300)
}

/** 提交/切账号前把还没落盘的签名写完，避免 loadSignatureHtml 读到旧值。 */
function flushSignatureSave() {
  if (!signatureSaveTimer) return
  clearTimeout(signatureSaveTimer)
  signatureSaveTimer = undefined
  persistSignature(setup.signature)
}

function openSetup() {
  flushSignatureSave()
  setup.open = true
  signatureError.value = ''
  setup.email = account.value?.email ?? setup.email
  setup.username = account.value?.username ?? setup.username
  setup.host = account.value?.host ?? setup.host
  setup.imapPort = account.value?.imapPort ?? setup.imapPort
  setup.smtpPort = account.value?.smtpPort ?? setup.smtpPort
  setup.signature = signature.value
  setup.trashRetentionDays = loadTrashRetentionDays(setup.email)
}

async function submitSetup() {
  clearTips()
  flushSignatureSave()
  const email = setup.email.trim()
  if (!email) return
  busy.value = true
  try {
    const next: MailAccount = {
      email,
      username: setup.username.trim() || email,
      host: setup.host.trim(),
      imapPort: setup.imapPort,
      smtpPort: setup.smtpPort,
    }
    const result = await mailVerify(next)
    account.value = next
    saveAccount(next)
    saveTrashRetentionDays(email, setup.trashRetentionDays)
    folders.value = result.folders
    saveFolderCache(result.folders)
    signature.value = loadSignatureHtml(email)
    setup.signature = signature.value
    setup.open = false
    // 账号变更后重启全局角标轮询，立刻按新账号统计未读。
    startMailBadge()
    await Promise.all([refreshDrafts(), refreshOutbox()])
    const inbox = pickInbox(result.folders)
    if (inbox) await openFolder(inbox.name)
    startPolling()
    void refreshArchiveBadge()
    notice.value = result.smtpOk ? '账号已连接' : 'IMAP 已连接，但 SMTP 认证失败，发信可能不可用'
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    busy.value = false
  }
}

/** 已保存账号的静默连接（密码由 Rust 从本地数据库读取）。 */
async function connectSaved(preferredMailbox?: string) {
  if (!account.value) return
  loading.value = true
  try {
    const result = await mailFolders(account.value)
    folders.value = result.folders
    saveFolderCache(result.folders)
    await Promise.all([refreshDrafts(), refreshOutbox()])
    const saved = preferredMailbox || savedMailbox()
    if (saved === LOCAL_ARCHIVE) {
      if (isArchiveView.value) void refresh()
      else await openFolder(LOCAL_ARCHIVE)
      return
    }
    const target = result.folders.find((folder) => folder.name === saved) ?? pickInbox(result.folders)
    if (target) {
      // 首屏已经用缓存打开过这个文件夹时只增量同步，避免列表清空再重画。
      if (target.name === mailbox.value && messages.value.length) void refresh()
      else await openFolder(target.name)
    }
    void refreshArchiveBadge()
  } catch (e) {
    const message = messageOf(e)
    error.value = message.includes('没有已保存的密码')
      ? '邮箱密码尚未同步：请退出后重新登录云上越秀，登录时会自动同步邮箱密码。'
      : message
    openSetup()
  } finally {
    loading.value = false
  }
}

/** 缓存优先：先立刻显示本地内容，再增量同步后刷新。 */
async function openFolder(name: string) {
  mailbox.value = name
  searchQuery.value = ''
  unreadOnly.value = false
  activeThreadKey.value = ''
  cancelPendingBody()
  clearSelection()
  // 记住当前账号停留的文件夹，重启后优先恢复。
  if (account.value) {
    localStorage.setItem(`yx.mail.mailbox.${account.value.email.toLowerCase()}`, name)
  }
  selected.value = null
  messages.value = []
  total.value = 0
  offline.value = false
  // 换文件夹后旧的跨文件夹补齐结果不能复用（键虽然相同，但用户预期重新展开再取）。
  extraMessages.value = []
  threadRequest += 1
  // 让还在飞的同步结果作废，避免旧文件夹的邮件覆盖新列表。
  refreshSeq += 1
  loading.value = false
  pageFailed.value = false
  if (listWrap.value) listWrap.value.scrollTop = 0
  clearTips()
  await loadCachedFirst()
  void refresh()
}

async function loadCachedFirst() {
  if (!account.value || !mailbox.value || isArchiveView.value) return
  const mailboxName = mailbox.value
  try {
    const page = await mailCachedPage(account.value.email, mailboxName, 0, PAGE_SIZE)
    // 读缓存期间又切了文件夹：这份结果属于旧文件夹，丢弃。
    if (mailbox.value !== mailboxName) return
    if (page.items.length || page.total) {
      mergePage(page.items)
      total.value = Math.max(total.value, page.total)
      void loadRelatedThreads()
    }
  } catch {
    // 缓存不可用不影响在线流程
  }
}

/** 增量同步 + 重新读缓存。`silent` 是页面轮询：不覆盖用户刚看到的提示（如「已删除」）。 */
async function refresh(options: { silent?: boolean } = {}) {
  if (!account.value || !mailbox.value) return
  // 归档只存在本地，不连 IMAP。
  if (isArchiveView.value) {
    await loadArchive(0, true)
    return
  }
  const current = account.value
  const mailboxName = mailbox.value
  const seq = ++refreshSeq
  loading.value = true
  if (!options.silent) clearTips()
  try {
    const result = await mailSync(current, mailboxName, 100)
    if (seq !== refreshSeq || mailbox.value !== mailboxName) return
    // 上一次的规则提示可以被本轮覆盖；用户动作的提示则要留着。
    if (ruleNotice && notice.value === ruleNotice) {
      notice.value = ''
      ruleNotice = ''
    }
    if (result.filed && !notice.value && !error.value) {
      ruleNotice = `已按规则处理 ${result.filed} 封新邮件`
      notice.value = ruleNotice
    }
    await replaceCachedPage(current, mailboxName, seq, result.total)
    if (seq !== refreshSeq || mailbox.value !== mailboxName) return
    offline.value = false
    await refreshUnread()
    void refreshDrafts()
    void refreshOutbox()
  } catch (e) {
    if (seq !== refreshSeq || mailbox.value !== mailboxName) return
    offline.value = true
    if (!messages.value.length) {
      const message = messageOf(e)
      await loadCachedFirst()
      if (messages.value.length) error.value = ''
      else error.value = message
    }
  } finally {
    if (seq === refreshSeq) loading.value = false
  }
}

async function replaceCachedPage(current: MailAccount, mailboxName: string, seq: number, remoteTotal = total.value) {
  const count = Math.max(PAGE_SIZE, messages.value.length)
  const page = await mailCachedPage(current.email, mailboxName, 0, count)
  if (seq !== refreshSeq || mailbox.value !== mailboxName || account.value?.email !== current.email) return
  messages.value = page.items.map((item) => ({ ...item, mailbox: mailboxName }))
  total.value = Math.max(remoteTotal, page.items.length)
  if (selection.value.size) {
    const alive = new Set(messages.value.map(itemKeyOf))
    selection.value = new Set([...selection.value].filter((key) => alive.has(key)))
  }
  void loadRelatedThreads()
}

async function onRulesReplayed() {
  const current = account.value
  const mailboxName = mailbox.value
  if (current && mailboxName.toUpperCase() === 'INBOX') {
    try {
      await replaceCachedPage(current, mailboxName, refreshSeq)
    } catch (e) {
      error.value = messageOf(e)
    }
  }
  await refreshUnread()
}

function maybeLoadMore() {
  const list = listWrap.value
  if (!list || pageFailed.value || !messages.value.length) return
  if (list.scrollHeight - list.scrollTop - list.clientHeight <= 160) void loadMore()
}

watch([loading, operating, total, () => messages.value.length], maybeLoadMore, { flush: 'post' })

async function loadMore(afterDelete = false) {
  if (!account.value || !mailbox.value || operating.value) return
  if (!afterDelete && (loading.value || messages.value.length >= total.value)) return
  const current = account.value
  const mailboxName = mailbox.value
  const offset = messages.value.length
  pageFailed.value = false
  if (isArchiveView.value) {
    await loadArchive(offset, false, afterDelete)
    return
  }
  const seq = afterDelete ? ++refreshSeq : refreshSeq
  const isCurrent = () => seq === refreshSeq && mailbox.value === mailboxName && account.value?.email === current.email
  loading.value = true
  if (!afterDelete) clearTips()
  try {
    try {
      const page = await mailList(current, mailboxName, offset, PAGE_SIZE)
      if (!isCurrent()) return
      total.value = page.total
      mergePage(page.items)
      offline.value = false
    } catch {
      if (!isCurrent()) return
      const page = await mailCachedPage(current.email, mailboxName, offset, PAGE_SIZE)
      if (!isCurrent()) return
      mergePage(page.items)
      offline.value = true
    }
    if (messages.value.length === offset && offset < total.value) pageFailed.value = true
    void loadRelatedThreads()
  } catch (e) {
    if (!isCurrent()) return
    pageFailed.value = true
    error.value = messageOf(e)
  } finally {
    if (isCurrent()) loading.value = false
  }
}

/** 合并去重：翻页结果与已显示内容可能有重叠。 */
function mergePage(items: MailSummary[]) {
  const seen = new Set(messages.value.map(itemKeyOf))
  const box = mailbox.value
  for (const raw of items) {
    const item = raw.mailbox ? raw : { ...raw, mailbox: box }
    const key = itemKeyOf(item)
    if (!seen.has(key)) {
      messages.value.push(item)
      seen.add(key)
    }
  }
}

function reload() {
  pageFailed.value = false
  void refresh()
}

/** 本地归档总数：侧栏徽标用，取一页只要 `total`。 */
async function refreshArchiveBadge() {
  if (!account.value) return
  try {
    const page = await mailArchivePage(account.value.email, 0, 1)
    archiveBadge.value = page.total
  } catch {
    // 归档库读不到不影响收信
  }
}

/** 读一页本地归档（`offset = 0` 时重置列表）。 */
async function loadArchive(offset: number, reset: boolean, silent = false) {
  if (!account.value) return
  const email = account.value.email
  const seq = ++refreshSeq
  const isCurrent = () => seq === refreshSeq && isArchiveView.value && account.value?.email === email
  loading.value = true
  if (!silent) clearTips()
  try {
    const page = await mailArchivePage(email, offset, PAGE_SIZE)
    // 读库期间已经切到别的文件夹：归档结果不能落到普通文件夹的列表里。
    if (!isCurrent()) return
    if (reset) {
      messages.value = []
      selection.value = new Set()
    }
    total.value = page.total
    archiveBadge.value = page.total
    mergePage(page.items)
    pageFailed.value = !page.items.length && offset < total.value
    offline.value = false
    if (reset) syncSelectedFromList()
  } catch (e) {
    if (!isCurrent()) return
    pageFailed.value = true
    error.value = messageOf(e)
  } finally {
    if (isCurrent()) loading.value = false
  }
}

/** 正文是否还在加载：只看当前这封，不被列表同步的 `loading` 干扰。 */
const bodyLoading = ref(false)

/** 取消未完成的正文加载（换文件夹、删除、移动、归档、标未读时调用）。 */
function cancelPendingBody() {
  if (!pendingBodyKey) return
  bodySeq += 1
  pendingBodyKey = ''
  bodyLoading.value = false
}

/**
 * 当前打开的邮件在列表里已被替换（删除/移动/归档、或者缓存里已经没有了）时关掉详情，
 * 免得右侧继续显示一封列表里找不到的正文。
 */
function syncSelectedFromList() {
  if (!selected.value || readingArchive.value) return
  const box = selectedMailbox.value
  if (box !== mailbox.value) return
  const uid = selected.value.uid
  if (messages.value.some((item) => itemKeyOf(item) === `${box}:${uid}`)) return
  selected.value = null
}

async function openMessage(item: MailSummary) {
  if (!account.value) return
  const parentGroup = baseDisplayConversations.value.find((group) =>
    group.items.some((entry) => itemKeyOf(entry) === itemKeyOf(item)),
  )
  if (parentGroup) activeThreadKey.value = parentGroup.key
  const current = account.value
  const seq = ++bodySeq
  // 跨文件夹补齐的邮件要按它自己的文件夹打开，不能用当前选中的文件夹。
  const mailboxName = item.mailbox || mailbox.value
  pendingBodyKey = itemKeyOf(item)
  selected.value = null
  selectedMailbox.value = mailboxName
  selectedSeen.value = item.seen
  moveTarget.value = ''
  clearTips()
  bodyLoading.value = true
  const archived = mailboxName === LOCAL_ARCHIVE
  try {
    const body = archived
      ? await mailArchiveBody(current.email, item.uid)
      : await mailBody(current, mailboxName, item.uid)
    // 连点两封时只保留最后一次的结果。
    if (seq !== bodySeq) return
    selected.value = body
  } catch (e) {
    if (seq !== bodySeq) return
    const cached = archived
      ? null
      : await mailCachedBody(current.email, mailboxName, item.uid).catch(() => null)
    if (seq !== bodySeq) return
    if (cached) {
      selected.value = cached
      offline.value = true
    } else {
      const message = messageOf(e)
      error.value = message
      // 服务端已经取不到这封（Rust 侧刚清掉本地缓存）：从列表里移除，别让用户再点一次。
      if (message.includes('不在服务器上')) {
        dropLocalMessage(mailboxName, item.uid)
        void refresh({ silent: true })
      }
      return
    }
  } finally {
    if (seq === bodySeq) {
      pendingBodyKey = ''
      bodyLoading.value = false
    }
  }
  if (!item.seen && !archived) {
    item.seen = true
    selectedSeen.value = true
    // 交给全局未读统计重算，避免本地增减与服务端/库里的值漂移。
    void mailMarkSeen(current, mailboxName, item.uid)
      .then(() => {
        // 等待期间列表可能被同步用旧快照重画过，按成功结果再标一次，别让行又变回未读。
        markLocalSeen(mailboxName, item.uid, true)
      })
      .catch(() => {})
      .then(() => refreshMailUnread())
  }
}

/** 每次渲染正文都换一个 token：只有当前这封邮件的桥脚本能发回被接受的消息。 */
function randomToken(): string {
  try {
    return crypto.randomUUID()
  } catch {
    return `${Date.now()}-${Math.random().toString(36).slice(2)}`
  }
}

/**
 * 读信正文只在换邮件时重新净化，避免每次渲染都解析一遍外部 HTML。
 * 正文 iframe 是 `allow-scripts` 的沙箱（没有 `allow-same-origin`），
 * 链接点击/右键由正文里的桥脚本 postMessage 回来。
 */
watch(
  selected,
  (body) => {
    closeLinkMenu()
    if (!body?.html) {
      reader.value = { html: '', token: '' }
      return
    }
    const token = randomToken()
    reader.value = { html: prepareReaderHtml(body.html, token), token }
  },
  { immediate: true },
)

async function openMailLink(href: string | null) {
  if (!href) return
  clearTips()
  try {
    await openUrl(href)
  } catch {
    error.value = '打开链接失败，请重试'
  }
}

/** 正文 iframe 发回的链接事件：点击直接开浏览器，右键弹自绘菜单。 */
function onMailFrameMessage(event: MessageEvent) {
  const data = event.data as MailLinkMessage | null
  if (!data || data.source !== MAIL_LINK_SOURCE) return
  if (!reader.value.token || data.token !== reader.value.token) return
  const href = typeof data.href === 'string' ? data.href.trim() : ''
  if (!href || !/^(?:https?:|mailto:)/i.test(href)) return
  if (data.action === 'menu') {
    const rect = mailFrame.value?.getBoundingClientRect()
    const x = typeof data.x === 'number' ? data.x : 0
    const y = typeof data.y === 'number' ? data.y : 0
    linkMenu.open = true
    linkMenu.href = href
    linkMenu.x = Math.min((rect?.left ?? 0) + x, window.innerWidth - 200)
    linkMenu.y = Math.min((rect?.top ?? 0) + y, window.innerHeight - 84)
    return
  }
  if (data.action === 'open') void openMailLink(href)
}

function closeLinkMenu() {
  linkMenu.open = false
  linkMenu.href = ''
}

function openLinkMenuTarget() {
  const href = linkMenu.href
  closeLinkMenu()
  if (href) void openMailLink(href)
}

async function copyLinkMenuTarget() {
  const href = linkMenu.href
  closeLinkMenu()
  if (!href) return
  clearTips()
  try {
    await navigator.clipboard.writeText(href)
    notice.value = '链接已复制'
  } catch {
    error.value = '复制链接失败'
  }
}

/** 可移动到的文件夹：排除当前文件夹与不可选中的虚拟节点。 */
const moveTargets = computed(() =>
  folders.value.filter(
    (folder) =>
      folder.name !== selectedMailbox.value && !folder.attributes.includes('NoSelect'),
  ),
)

function markLocalSeen(mailboxName: string, uid: number, seen: boolean) {
  for (const item of [...messages.value, ...extraMessages.value]) {
    if (item.uid === uid && (item.mailbox || mailbox.value) === mailboxName) item.seen = seen
  }
}

/** 列表悬浮快捷操作：服务端成功后同步页内、会话补齐和当前正文的已读状态。 */
async function toggleMessageSeen(item: MailSummary) {
  const current = account.value
  const box = item.mailbox || mailbox.value
  if (!current || operating.value || box === LOCAL_ARCHIVE) return
  const uid = item.uid
  const next = !item.seen
  operating.value = true
  clearTips()
  try {
    await mailSetSeen(current, box, uid, next)
    markLocalSeen(box, uid, next)
    if (selected.value && selectedMailbox.value === box && selected.value.uid === uid) {
      selectedSeen.value = next
    }
    await refreshMailUnread()
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    operating.value = false
  }
}

/** 从列表与正文缓存移除被移动/删除的邮件。 */
function dropLocalMessage(mailboxName: string, uid: number) {
  const key = `${mailboxName}:${uid}`
  if (pendingBodyKey === key) cancelPendingBody()
  // 被删/被移走的就是当前打开的这封时，详情列一起关掉，避免留着打不开的正文。
  if (selected.value && selected.value.uid === uid && selectedMailbox.value === mailboxName) {
    selected.value = null
  }
  messages.value = messages.value.filter((item) => itemKeyOf(item) !== key)
  extraMessages.value = extraMessages.value.filter((item) => itemKeyOf(item) !== key)
  // 只有当前文件夹的列表总数才需要同步减一；跨文件夹条目不影响当前页总数。
  if (mailboxName === mailbox.value) total.value = Math.max(0, total.value - 1)
}

async function toggleSelectedSeen() {
  if (!account.value || !selected.value || operating.value || readingArchive.value) return
  const current = account.value
  const box = selectedMailbox.value
  const uid = selected.value.uid
  const next = !selectedSeen.value
  operating.value = true
  cancelPendingBody()
  clearTips()
  try {
    await mailSetSeen(current, box, uid, next)
    selectedSeen.value = next
    markLocalSeen(box, uid, next)
    await refreshMailUnread()
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    operating.value = false
  }
}

async function moveSelected() {
  if (!account.value || !selected.value || !moveTarget.value || operating.value) return
  if (readingArchive.value) return
  const current = account.value
  const box = selectedMailbox.value
  const uid = selected.value.uid
  const target = moveTarget.value
  operating.value = true
  cancelPendingBody()
  clearTips()
  try {
    await mailMove(current, box, uid, target)
    dropLocalMessage(box, uid)
    selected.value = null
    moveTarget.value = ''
    notice.value = `已移动到「${folderLabel(target)}」`
    await refreshMailUnread()
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    operating.value = false
  }
}

/**
 * 删除邮件：草稿箱、已发送、已删除等文件夹都直接执行，不再弹确认弹窗；
 * 真正执行仍由 `deleteMailKeys` 按文件夹合并 UID 批量处理。
 */
function requestDelete(keys: string[]) {
  if (!keys.length || operating.value) return
  void deleteMailKeys(keys)
}

function askClearTrash() {
  if (operating.value) return
  void clearTrash()
}

/** 每个文件夹用一个 UID 集合删除，行内按钮只处理传入的邮件。 */
async function deleteMailKeys(keys: string[]) {
  const current = account.value
  if (!current || operating.value) return
  const source = mailbox.value
  const hadMessages = messages.value.length > 0
  const byMailbox = new Map<string, number[]>()
  const draftsByKey = new Map(drafts.value.map((draft) => [draftKey(draft.id), draft.id]))
  operating.value = true
  cancelPendingBody()
  clearTips()
  let deleted = 0
  let refill = false
  try {
    for (const key of keys) {
      const id = draftsByKey.get(key)
      if (id) {
        await mailDraftDiscard(current, id)
        await mailDraftDelete(current.email, id)
        deleted++
        continue
      }
      const split = key.lastIndexOf(':')
      const box = key.slice(0, split)
      const uids = byMailbox.get(box) ?? []
      uids.push(Number(key.slice(split + 1)))
      byMailbox.set(box, uids)
    }
    for (const [box, uids] of byMailbox) {
      const removed = box === LOCAL_ARCHIVE
        ? await mailArchiveDelete(current.email, uids)
        : await mailDeleteMany(current, box, uids)
      deleted += removed
      if (account.value?.email !== current.email) return
      if (box === LOCAL_ARCHIVE) archiveBadge.value = Math.max(0, archiveBadge.value - removed)
      for (const uid of uids) dropLocalMessage(box, uid)
    }
    if (account.value?.email === current.email && mailbox.value === source) {
      notice.value = `已删除 ${deleted} 封`
      refill = hadMessages && !messages.value.length
    }
    await refreshMailUnread()
  } catch (e) {
    if (account.value?.email === current.email && mailbox.value === source) {
      error.value = messageOf(e)
      void refresh({ silent: true })
    }
  } finally {
    if (account.value?.email === current.email) {
      if (keys.some((key) => draftsByKey.has(key))) await refreshDrafts()
      if (mailbox.value === source) {
        const deletedKeys = new Set(keys)
        selection.value = new Set([...selection.value].filter((key) => !deletedKeys.has(key)))
      }
    }
    operating.value = false
  }
  if (refill && account.value?.email === current.email && mailbox.value === source && !messages.value.length) {
    await loadMore(true)
  }
}

/** 清空「已删除」：服务端整文件夹清理，不依赖当前只加载了几页。 */
async function clearTrash() {
  const current = account.value
  if (!current || operating.value) return
  operating.value = true
  cancelPendingBody()
  clearTips()
  try {
    const count = await mailClearTrash(current)
    messages.value = []
    extraMessages.value = []
    total.value = 0
    clearSelection()
    selected.value = null
    notice.value = count ? `已清空 ${count} 封` : '垃圾箱已经是空的'
    await refreshMailUnread()
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    operating.value = false
  }
}

async function refreshUnread() {
  await refreshMailUnread()
}

/** 正文打开时继续同步当前文件夹，本地归档无须连接 IMAP。 */
function pollFolder() {
  if (mailbox.value && !isArchiveView.value && !loading.value && !operating.value)
    void refresh({ silent: true })
}

function syncInboxWhenVisible() {
  if (document.visibilityState === 'visible' && mailbox.value.toUpperCase() === 'INBOX')
    pollFolder()
}

function startPolling() {
  if (pollTimer) return
  pollTimer = setInterval(pollFolder, 60000)
  window.addEventListener('focus', syncInboxWhenVisible)
  document.addEventListener('visibilitychange', syncInboxWhenVisible)
}

/** 整个文件夹一键已读（服务端 UNSEEN 全部打 \Seen，再刷本地缓存）。 */
async function markAllSeen() {
  const current = account.value
  const box = mailbox.value
  if (!current || !box || operating.value || isArchiveView.value) return
  operating.value = true
  clearTips()
  try {
    const changed = await mailMarkAllSeen(current, box)
    for (const item of [...messages.value, ...extraMessages.value]) {
      if ((item.mailbox || box) === box) item.seen = true
    }
    if (selected.value && selectedMailbox.value === box) selectedSeen.value = true
    notice.value = changed ? `已把 ${changed} 封标为已读` : '这里已经没有未读邮件了'
    await refreshMailUnread()
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    operating.value = false
  }
}

/** 归档当前打开的邮件：先存本地再删服务端。 */
async function archiveCurrent() {
  const current = account.value
  if (!current || !selected.value || operating.value) return
  const box = selectedMailbox.value
  const uid = selected.value.uid
  if (box === LOCAL_ARCHIVE) return
  operating.value = true
  cancelPendingBody()
  clearTips()
  try {
    const count = await mailArchive(current, box, [uid])
    dropLocalMessage(box, uid)
    archiveBadge.value += count
    selected.value = null
    notice.value = count ? '已归档到本地，并从服务端删除' : '这封邮件已经不在服务端了'
    await refreshMailUnread()
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    operating.value = false
  }
}

/** 批量归档选中的邮件（按文件夹分组，归档后服务端不再保留）。 */
async function archiveSelected() {
  const current = account.value
  if (!current || !selection.value.size || operating.value || isArchiveView.value) return
  const byMailbox = new Map<string, number[]>()
  for (const item of [...messages.value, ...extraMessages.value]) {
    if (!selection.value.has(itemKeyOf(item))) continue
    const box = item.mailbox || mailbox.value
    if (box === LOCAL_ARCHIVE) continue
    const list = byMailbox.get(box) ?? []
    list.push(item.uid)
    byMailbox.set(box, list)
  }
  if (!byMailbox.size) return
  operating.value = true
  clearTips()
  let archived = 0
  try {
    for (const [box, uids] of byMailbox) {
      archived += await mailArchive(current, box, uids)
      for (const uid of uids) dropLocalMessage(box, uid)
    }
    archiveBadge.value += archived
    clearSelection()
    notice.value = `已将 ${archived} 封归档到本地`
    await refreshMailUnread()
  } catch (e) {
    error.value = messageOf(e)
    // 失败前可能已经搬走了一部分，重新同步让列表回到真实状态。
    clearSelection()
    void refresh({ silent: true })
  } finally {
    operating.value = false
  }
}

/** 文件夹增删改后同步侧栏；当前文件夹被删掉时退回收件箱。 */
function onFoldersUpdated(next: MailFolder[]) {
  folders.value = next
  if (!mailbox.value || mailbox.value === LOCAL_ARCHIVE) return
  if (next.some((folder) => folder.name === mailbox.value)) return
  const inbox = pickInbox(next)
  if (inbox) void openFolder(inbox.name)
  else {
    mailbox.value = ''
    messages.value = []
    total.value = 0
    selected.value = null
  }
}

/** 组装预填内容：账号与签名由这里补齐，写信窗口只负责编辑。 */
function openComposeWindowWith(input: {
  title: string
  draftId?: string
  to?: string
  cc?: string
  bcc?: string
  subject?: string
  body?: string
  html?: boolean
  attachments?: string[]
  inReplyTo?: string
  references?: string[]
  savedHint?: string
}) {
  const current = account.value
  if (!current) {
    error.value = '还没有配置邮箱账号'
    return
  }
  const seed: ComposeSeed = {
    title: input.title,
    account: current,
    signatureHtml: signature.value,
    draftId: input.draftId ?? '',
    to: input.to ?? '',
    cc: input.cc ?? '',
    bcc: input.bcc ?? '',
    subject: input.subject ?? '',
    body: input.body ?? '',
    html: input.html ?? false,
    attachments: input.attachments ?? [],
    inReplyTo: input.inReplyTo ?? '',
    references: input.references ?? [],
    savedHint: input.savedHint ?? '',
  }
  openComposeWindow(seed).catch((e) => {
    error.value = messageOf(e)
  })
}

function openCompose() {
  clearTips()
  openComposeWindowWith({ title: '写信', body: newMailBody(), html: true })
}

/** 打开本地草稿继续写（同一封草稿重复点击只会聚焦已开的窗口）。 */
function openDraft(draft: MailDraft) {
  clearTips()
  openComposeWindowWith({
    title: '编辑草稿',
    draftId: draft.id,
    to: draft.to,
    cc: draft.cc,
    bcc: draft.bcc,
    subject: draft.subject,
    body: draft.body,
    html: draft.html,
    attachments: [...draft.attachments],
    inReplyTo: draft.inReplyTo ?? '',
    references: [...draft.references],
    savedHint: `草稿更新于 ${friendlyDate(new Date(draft.updatedAt).toISOString())}`,
  })
}

function replyTo(body: MailBody) {
  fillReply(body)
}

/** 回复所有：收件人＝原发件人 + 原收件人，抄送保持原抄送不变。 */
function replyAllTo(body: MailBody) {
  const to: string[] = []
  const seen = new Set<string>()
  for (const address of splitAddressList(`${body.from},${body.to}`)) {
    const email = address.email.trim()
    const lower = email.toLowerCase()
    if (!email || seen.has(lower)) continue
    seen.add(lower)
    to.push(email)
  }
  fillReply(body, body.cc, to.join(', '))
}

/** 签名 HTML 后面空两行，和正文隔开；纯文本签名在保存时已经转成 HTML。 */
function signatureHtml(): string {
  const html = signature.value.trim()
  return html ? `${html}<br><br>` : ''
}

/** 新建邮件时签名前面留出的空行数：让用户从第一行开始写正文。 */
const NEW_MAIL_BLANK_LINES = 3

/** 新建邮件正文：签名不顶第一行，前面空几行给用户写正文；没有签名就不留空行。 */
function newMailBody(): string {
  const sig = signatureHtml()
  return sig ? `${'<p><br></p>'.repeat(NEW_MAIL_BLANK_LINES)}${sig}` : ''
}

/** 回复 / 回复所有共用：签名在引用原文之前；原邮件是 HTML 时保留排版。 */
function fillReply(body: MailBody, cc = '', to = '') {
  clearTips()
  const when = body.date ? friendlyDate(body.date) : '此前'
  const who = body.fromName || body.from
  const quote = body.html
    ? `<blockquote>${sanitizeMailHtml(body.html)}</blockquote>`
    : `<blockquote>${textToHtml(plainBody(body))}</blockquote>`
  openComposeWindowWith({
    title: '回复',
    to: to || extractEmail(body.from),
    cc,
    subject: withPrefix(body.subject, /^(re|回复)\s*[:：]/i, 'Re: '),
    body: `${signatureHtml()}<p>在 ${textToHtml(when)}，${textToHtml(who)} 写道：</p>${quote}`,
    html: true,
    inReplyTo: body.messageId ?? '',
    references: threadReferences(body),
  })
}

/** 待确认是否带附件转发的原邮件快照：弹窗期间切换选中邮件也不影响结果。 */
interface ForwardChoice {
  body: MailBody
  attachments: MailAttachment[]
  archived: boolean
  mailbox: string
  uid: number
}

const forwardDialog = ref<ForwardChoice | null>(null)
const forwardBusy = ref(false)
const forwardError = ref('')

/** 转发不带线程头，避免被归到原会话。带附件时先弹窗让用户选择。 */
function forwardOf(body: MailBody) {
  clearTips()
  if (body.attachments.length) {
    forwardError.value = ''
    forwardDialog.value = {
      body,
      attachments: [...body.attachments],
      archived: readingArchive.value,
      mailbox: selectedMailbox.value,
      uid: body.uid,
    }
    return
  }
  openForwardCompose(body, [])
}

function closeForwardDialog() {
  if (forwardBusy.value) return
  forwardDialog.value = null
  forwardError.value = ''
}

/** 确认转发：需要附件时先下载/导出到本地，再把路径交给写信窗口。 */
async function confirmForward(includeAttachments: boolean) {
  const choice = forwardDialog.value
  if (!choice || forwardBusy.value) return
  clearTips()
  if (!includeAttachments) {
    forwardDialog.value = null
    forwardError.value = ''
    openForwardCompose(choice.body, [])
    return
  }
  const current = account.value
  if (!current) {
    forwardError.value = '还没有配置邮箱账号'
    return
  }
  forwardBusy.value = true
  forwardError.value = ''
  try {
    const files = choice.attachments.map((attachment) => ({
      index: attachment.index,
      name: attachment.name,
    }))
    const paths = choice.archived
      ? await mailArchiveAttachmentExport(current.email, choice.uid, files)
      : await mailAttachmentExport(current, choice.mailbox, choice.uid, files)
    forwardDialog.value = null
    openForwardCompose(choice.body, paths)
    notice.value = `已带入 ${paths.length} 个附件，可在写信窗口移除`
  } catch (e) {
    forwardError.value = messageOf(e)
  } finally {
    forwardBusy.value = false
  }
}

function openForwardCompose(body: MailBody, attachments: string[]) {
  const header = [
    '---------- 转发邮件 ----------',
    `发件人：${body.fromName ? `${body.fromName} <${body.from}>` : body.from}`,
    `日期：${body.date ? friendlyDate(body.date) : '未知'}`,
    `主题：${body.subject || '(无主题)'}`,
    `收件人：${body.to || '(未知)'}`,
  ]
  if (body.cc) header.push(`抄送：${body.cc}`)
  const quote = body.html
    ? sanitizeMailHtml(body.html, { keepInlineImages: true })
    : textToHtml(plainBody(body))
  openComposeWindowWith({
    title: '转发',
    subject: withPrefix(body.subject, /^(fwd|fw|转发)\s*[:：]/i, 'Fwd: '),
    body: `${signatureHtml()}<p>${header.map(textToHtml).join('<br>')}</p>${quote}`,
    html: true,
    attachments,
  })
}

function withPrefix(subject: string, pattern: RegExp, prefix: string): string {
  return pattern.test(subject) ? subject : `${prefix}${subject || '(无主题)'}`
}

/** References 只保留最近 20 个，避免头部无限增长。 */
function threadReferences(body: MailBody): string[] {
  const list = [...body.references]
  if (body.messageId) list.push(body.messageId)
  return list.filter(Boolean).slice(-20)
}

/** 纯文本正文优先；只有 HTML 时做保守去标签。 */
function plainBody(body: MailBody): string {
  if (body.text) return body.text
  if (!body.html) return ''
  return body.html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

function extractEmail(value: string): string {
  const match = value.match(/<([^>]+)>/)
  return (match ? match[1] : value).trim()
}

/** 正在预览/打开的附件序号；同一时间只处理一个，避免重复下载整封邮件。 */
const attachmentBusy = ref<number | null>(null)

/** 应用内能直接渲染的图片后缀（WebView 不支持的格式仍可「另存为」后打开）。 */
const PREVIEW_IMAGE_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'avif', 'svg', 'tif', 'tiff', 'heic', 'heif',
])

function attachmentExtension(attachment: MailAttachment): string {
  return (attachment.name.split('.').pop() || '').toLowerCase()
}

/** 图片走应用内预览，其它格式交给系统默认程序。 */
function isImageAttachment(attachment: MailAttachment): boolean {
  if (attachment.mime.toLowerCase().startsWith('image/')) return true
  return PREVIEW_IMAGE_EXTENSIONS.has(attachmentExtension(attachment))
}

function attachmentHint(attachment: MailAttachment): string {
  const action = isImageAttachment(attachment) ? '点击预览' : '点击用系统程序打开'
  return `${attachment.mime || '未知类型'} · ${formatSize(attachment.size)} · ${action}`
}

/** 点击附件：图片开预览窗口，其它格式交给系统默认程序。 */
async function openAttachment(attachment: MailAttachment) {
  if (!account.value || !selected.value || attachmentBusy.value !== null) return
  const seq = bodySeq
  const body = selected.value
  // 归档邮件的附件从 `mail.db` 里的原文取，不走 IMAP。
  const archived = readingArchive.value
  attachmentBusy.value = attachment.index
  clearTips()
  try {
    if (isImageAttachment(attachment)) {
      const base64 = archived
        ? await mailArchiveAttachmentPreview(account.value.email, body.uid, attachment.index)
        : await mailAttachmentPreview(
            account.value,
            selectedMailbox.value,
            body.uid,
            attachment.index,
          )
      if (seq !== bodySeq || selected.value !== body) return
      const extension = attachmentExtension(attachment)
      const mime = attachment.mime || `image/${extension === 'jpg' ? 'jpeg' : extension || 'png'}`
      await openImagePreviewWindow(`${attachment.name} · 附件预览`, {
        images: [
          {
            downloadUrl: '',
            extension,
            size: attachment.size,
            fileName: attachment.name,
            dataUrl: `data:${mime};base64,${base64}`,
          },
        ],
        index: 0,
      })
      return
    }
    const path = archived
      ? await mailArchiveAttachmentOpen(
          account.value.email,
          body.uid,
          attachment.index,
          attachment.name,
        )
      : await mailAttachmentOpen(
          account.value,
          selectedMailbox.value,
          body.uid,
          attachment.index,
          attachment.name,
        )
    if (seq !== bodySeq || selected.value !== body) return
    notice.value = `已用系统程序打开：${path}`
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    attachmentBusy.value = null
  }
}

async function saveAttachment(attachment: MailAttachment) {
  if (!account.value || !selected.value || attachmentBusy.value !== null) return
  const seq = bodySeq
  const body = selected.value
  const path = await save({ defaultPath: attachment.name })
  if (seq !== bodySeq || selected.value !== body) return
  if (!path) return
  attachmentBusy.value = attachment.index
  clearTips()
  // 归档邮件的附件从 `mail.db` 里的原文取，不走 IMAP。
  const archived = readingArchive.value
  try {
    const size = archived
      ? await mailArchiveAttachment(account.value.email, selected.value.uid, attachment.index, path)
      : await mailAttachmentSave(
          account.value,
          selectedMailbox.value,
          selected.value.uid,
          attachment.index,
          path,
        )
    notice.value = `已保存附件（${formatSize(size)}）：${path}`
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    attachmentBusy.value = null
  }
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

async function refreshDrafts() {
  if (!account.value) return
  try {
    drafts.value = await mailDrafts(account.value.email)
  } catch {
    // 草稿读取失败不打断主流程
  }
}

async function refreshOutbox() {
  if (!account.value) return
  try {
    outbox.value = await mailOutbox(account.value.email)
  } catch {
    // 发件箱读取失败不打断主流程
  }
}

/** 侧栏点发件箱条目 = 重试发送；成功即移出队列。 */
async function retryOutbox(item: OutboxItem) {
  const current = account.value
  if (!current || outboxBusy.value) return
  outboxBusy.value = item.id
  clearTips()
  try {
    await mailOutboxSend(current, item.id)
    notice.value = '「待发送」里的邮件已发出'
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    outboxBusy.value = ''
    await refreshOutbox()
  }
}

async function removeOutbox(id: string) {
  if (!account.value) return
  await mailOutboxRemove(account.value.email, id).catch(() => {})
  await refreshOutbox()
}

/** 写信窗口关窗后回传结果：刷新草稿/待发送，需要时提示一句话。 */
function onComposeResult(result: ComposeResult) {
  if (result.notice) notice.value = result.notice
  void refreshDrafts()
  if (result.kind === 'queued') void refreshOutbox()
  void refreshMailUnread()
}

function shortDate(value: string | null): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value.slice(0, 10)
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  return sameDay ? time : `${date.getMonth() + 1}-${date.getDate()}`
}

function friendlyDate(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

// 换邮件时收起收件人；关闭详情时重置移动目标。
watch(selected, (value) => {
  recipientsExpanded.value = false
  if (value) return
  moveTarget.value = ''
})

interface MailDeepLink {
  kind: 'mail' | 'archive' | 'draft' | 'outbox'
  mailbox: string
  uid: number
  id: string
  subject: string
  from: string
  fromName: string
  date: string
  seen: boolean
}

/** 全局搜索深链：/mail?kind=&mailbox=&uid= 或 /mail?kind=draft|outbox&id= */
function readMailDeepLink(): MailDeepLink | null {
  const rawKind = String(route.query.kind || 'mail')
  const kind: MailDeepLink['kind'] =
    rawKind === 'archive' || rawKind === 'draft' || rawKind === 'outbox' ? rawKind : 'mail'
  const id = String(route.query.id || '')
  if (kind === 'draft' || kind === 'outbox') {
    return id
      ? {
          kind,
          mailbox: '',
          uid: 0,
          id,
          subject: String(route.query.subject || ''),
          from: String(route.query.from || ''),
          fromName: String(route.query.fromName || ''),
          date: String(route.query.date || ''),
          seen: true,
        }
      : null
  }
  const mailbox = String(route.query.mailbox || (kind === 'archive' ? LOCAL_ARCHIVE : ''))
  const uid = Number(route.query.uid || 0)
  if (!mailbox || !Number.isFinite(uid) || uid <= 0) return null
  return {
    kind,
    mailbox,
    uid,
    id: '',
    subject: String(route.query.subject || ''),
    from: String(route.query.from || ''),
    fromName: String(route.query.fromName || ''),
    date: String(route.query.date || ''),
    seen: String(route.query.seen || '0') === '1',
  }
}

async function applyMailDeepLink(link: MailDeepLink): Promise<void> {
  if (link.kind === 'draft') {
    await refreshDrafts()
    const draft = drafts.value.find((item) => item.id === link.id)
    if (draft) openDraft(draft)
    else notice.value = '这条草稿已不存在或已被删除'
  } else if (link.kind === 'outbox') {
    await refreshOutbox()
    const item = outbox.value.find((entry) => entry.id === link.id)
    if (item) outboxFocus.value = item.id
    else notice.value = '这条待发送邮件已发出或已被移除'
  } else {
    if (!account.value) return
    if (link.mailbox !== mailbox.value) await openFolder(link.mailbox)
    let summary: MailSummary | null = null
    if (link.kind !== 'archive') {
      const page = await mailCachedPage(account.value.email, link.mailbox, 0, 100).catch(() => null)
      summary = page?.items.find((item) => item.uid === link.uid) ?? null
    }
    await openMessage(
      summary ?? {
        uid: link.uid,
        subject: link.subject,
        from: link.from,
        fromName: link.fromName,
        date: link.date || null,
        flags: [],
        seen: link.seen,
        threadId: null,
        threaded: false,
        threadIndex: null,
        mailbox: link.mailbox,
      },
    )
  }
  if (route.query.uid || route.query.id) void router.replace({ path: '/mail' })
}

watch(
  mailbox,
  (name) => {
    sortOrder.value = readMailSortOrder(name)
    setMailInboxActive(name.toUpperCase() === 'INBOX')
  },
  { immediate: true },
)
watch(mailAutoReplayRevision, () => void onRulesReplayed())

onMounted(async () => {
  folderWidth.value = readMailWidth(
    'yx.mail.view.folderWidth',
    MAIL_FOLDER_WIDTH_DEFAULT,
    FOLDER_MIN,
    FOLDER_MAX,
  )
  listWidth.value = readMailWidth(
    'yx.mail.view.listWidth',
    MAIL_LIST_WIDTH_DEFAULT,
    LIST_MIN,
    Number.MAX_SAFE_INTEGER,
  )
  density.value = readMailDensity()
  window.addEventListener('message', onMailFrameMessage)
  startPolling()
  // 写信窗口关窗/发信/存待发送后回传结果，这里刷新草稿与待发送
  unlistenCompose = await listen<ComposeResult>(COMPOSE_RESULT_EVENT, (event) => {
    onComposeResult(event.payload)
  })
  if (!account.value) {
    // 正常情况下登录云上越秀时已写入邮箱账号；这里仅兜底旧数据/未登录的场景。
    const fromLogin = loadCreds()?.username
    if (fromLogin) {
      const derived = deriveMailAccount(fromLogin)
      account.value = derived
      saveAccount(derived)
      // 账号刚推导出来时同步一次签名（切换账号后不应沿用上一个人的）。
      signature.value = loadSignatureHtml(derived.email)
      setup.signature = signature.value
    } else {
      openSetup()
      return
    }
  }
  startMailBadge()
  // 首屏先用上次的文件夹列表 + 本地缓存邮件画出来；IMAP 校验/同步放后台，
  // 不用等握手完成才有界面。
  folders.value = loadFolderCache()
  const link = readMailDeepLink()
  const preferred =
    link && (link.kind === 'mail' || link.kind === 'archive') ? link.mailbox : ''
  const saved = preferred || savedMailbox()
  const initial =
    saved === LOCAL_ARCHIVE
      ? LOCAL_ARCHIVE
      : saved && folders.value.some((folder) => folder.name === saved)
        ? saved
        : pickInbox(folders.value)?.name ?? ''
  if (initial) void openFolder(initial)
  if (link) {
    await connectSaved(preferred || undefined)
    await applyMailDeepLink(link)
  } else {
    void connectSaved()
  }
  // 通讯录里的「写邮件」：带邮箱跳过来，直接开写信窗口把收件人填好
  const target = typeof route.query.to === 'string' ? route.query.to.trim() : ''
  if (target) {
    openComposeWindowWith({ title: '写信', to: target, body: newMailBody(), html: true })
    void router.replace({ path: '/mail' })
  }
})

/** 已停留在邮件页时，再次从全局搜索点结果也生效。 */
watch(
  () => [route.query.kind, route.query.mailbox, route.query.uid, route.query.id],
  async () => {
    const link = readMailDeepLink()
    if (!link || !account.value) return
    await applyMailDeepLink(link)
  },
)

onUnmounted(() => {
  window.removeEventListener('message', onMailFrameMessage)
  flushSignatureSave()
  setMailInboxActive(false)
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = undefined
  if (bannerTimer) clearTimeout(bannerTimer)
  bannerTimer = undefined
  window.removeEventListener('focus', syncInboxWhenVisible)
  document.removeEventListener('visibilitychange', syncInboxWhenVisible)
  unlistenCompose?.()
  unlistenCompose = undefined
})
</script>

<style scoped>
.mail-layout {
  display: grid;
  grid-template-columns:
    56px var(--folder-w, 200px) 6px var(--list-w, 330px) 6px minmax(0, 1fr);
  height: 100%;
  min-height: 0;
}
/* 可拖动分隔条：视觉上只是一条竖线，热区 6px */
.splitter {
  position: relative;
  cursor: col-resize;
  background: transparent;
  touch-action: none;
}
.splitter::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 50%;
  width: 1px;
  transform: translateX(-50%);
  background: var(--border);
}
.splitter:hover::after { width: 2px; background: var(--primary); }
.mail-layout.resizing .mail-html { pointer-events: none; }
.folder-panel {
  background: var(--panel);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  min-width: 0;
}
.panel-header {
  height: var(--titlebar-height);
  padding: 0 12px 0 20px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  border-bottom: 1px solid var(--border);
}
.panel-header h3 { font-size: 15px; font-weight: 600; }
.folder-list { list-style: none; flex: 1; overflow-y: auto; padding: 4px 0; }
.folder-list li {
  padding: 8px 14px 8px 18px; font-size: 13px; cursor: pointer;
  display: flex; align-items: center; gap: 8px;
}
.folder-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.folder-badge {
  min-width: 16px; height: 16px; padding: 0 4px; border-radius: 8px;
  background: var(--primary); color: #fff; font-size: 10px; line-height: 16px;
  text-align: center; flex-shrink: 0;
}
.folder-list li:hover { background: var(--hover); }
.folder-list li.active { background: var(--primary-soft); color: var(--primary-soft-text); font-weight: 600; }
.folder-badge.muted { background: var(--border-strong, var(--border)); color: var(--text-muted); }
.folder-list li.empty { color: var(--text-muted); cursor: default; font-size: 12px; }
.draft-section {
  border-top: 1px solid var(--border);
  max-height: 32vh; display: flex; flex-direction: column; flex-shrink: 0;
}
.draft-head {
  display: flex; align-items: center; gap: 6px;
  padding: 8px 18px 4px; font-size: 11px; color: var(--text-muted);
}
.draft-count { color: var(--primary); font-weight: 600; }
.draft-list { list-style: none; overflow-y: auto; padding-bottom: 4px; }
.draft-list li {
  display: flex; align-items: center; gap: 6px;
  padding: 5px 12px 5px 18px; font-size: 12px; cursor: pointer;
}
.draft-list li:hover { background: var(--hover); }
.draft-list li.focused { background: var(--selected); }
.draft-subject { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.draft-cloud { flex-shrink: 0; font-size: 11px; color: var(--text-muted); }
.draft-subject.failed { color: var(--danger); }
.draft-remove {
  width: 16px; height: 16px; border-radius: 4px; flex-shrink: 0;
  font-size: 10px; color: var(--text-muted);
  background: transparent; padding: 0;
}
.draft-remove:hover { background: var(--danger-soft); color: var(--danger); }
.folder-footer {
  border-top: 1px solid var(--border);
  padding: 8px 12px; display: flex; align-items: center; gap: 8px;
}
.account { flex: 1; font-size: 11px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.link { font-size: 12px; color: var(--link); background: transparent; padding: 0; }
.draft-list li .draft-remove { background: transparent; }
.local-drafts {
  border-bottom: 1px solid var(--divider);
  background: var(--bg-subtle);
  padding: 4px 0 2px;
}
.local-drafts-head {
  display: flex; align-items: center; gap: 6px;
  padding: 4px 18px; font-size: 11px; color: var(--text-muted);
}
.list-column,
.reader-column {
  display: flex; flex-direction: column;
  min-width: 0; min-height: 0; background: var(--surface);
}
.reader-empty { margin: auto; }
.mail-header {
  height: var(--titlebar-height); flex-shrink: 0;
  display: flex; align-items: center; gap: 6px;
  padding: 0 12px; border-bottom: 1px solid var(--border);
}
.mail-header .ghost { padding-inline: 6px; }
.mail-header h4 { font-size: 14px; font-weight: 600; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.count { white-space: nowrap; font-size: 12px; color: var(--text-muted); }
.spacer { flex: 1; }
.banner {
  margin: 0; padding: 8px 10px 8px 16px; font-size: 12px;
  display: flex; align-items: center; gap: 8px;
}
.banner-text { flex: 1; min-width: 0; word-break: break-word; }
.banner-close {
  flex-shrink: 0; width: 22px; height: 22px; padding: 0;
  display: inline-flex; align-items: center; justify-content: center;
  border: none; border-radius: 4px; background: transparent; color: inherit;
  cursor: pointer; opacity: 0.75;
}
.banner-close:hover { opacity: 1; background: color-mix(in srgb, currentColor 12%, transparent); }
.banner-close svg { width: 14px; height: 14px; }
.banner.error { background: var(--danger-soft); color: var(--danger); }
.banner.notice { background: var(--success-soft); color: var(--success); }
.banner.offline { background: var(--warning-soft); color: var(--warning-text); }
.list-wrap { flex: 1; overflow-y: auto; display: flex; flex-direction: column; }
.msg-list { list-style: none; user-select: none; }
.local-drafts { user-select: none; }
.msg-row, .thread-items li {
  position: relative;
  display: flex; gap: 8px; padding: 10px;
  border-bottom: 1px solid var(--divider); cursor: pointer;
}
.msg-row:hover, .thread-items li:hover { background: var(--hover); }
.msg-row.active, .thread-items li.active { background: var(--primary-soft); }
.msg-row.chosen, .thread-items li.chosen, .draft-list li.chosen {
  background: var(--primary-soft);
  box-shadow: inset 3px 0 var(--primary);
}
.row-delete {
  align-self: center; flex: 0 0 24px; width: 24px; height: 24px;
  padding: 0; background: transparent; color: var(--text-muted);
  opacity: 0; pointer-events: none;
}
/* 邮件列表里的删除按钮脱离文档流，悬停时浮在日期上，宽度全让给文字 */
.msg-row > .row-delete, .thread-items li > .row-delete {
  position: absolute; top: 6px; right: 4px; flex: none;
  display: flex; align-items: center; justify-content: center;
}
.msg-row.threaded > .row-delete { right: 26px; }
.msg-row:hover > .row-delete, .thread-items li:hover > .row-delete,
.draft-list li:hover > .row-delete, .row-delete:focus-visible {
  opacity: 1; pointer-events: auto;
}
/* 删除进行中时列表里的按钮是浮在日期上的，别让 disabled 的半透明图标压住日期 */
.msg-row > .row-delete:disabled,
.thread-items li > .row-delete:disabled { opacity: 0; }
/* 按钮浮在日期位置，悬停时把日期让出来，避免图标压在文字上 */
.msg-row:hover .date, .thread-items li:hover .date { opacity: 0; }
.row-delete:hover { color: var(--danger); background: var(--danger-soft); }
.msg-row.unread .subject, .thread-items li.unread .subject { font-weight: 600; }
.msg-row.unread .from, .thread-items li.unread .from { color: var(--text); }
.thread-items { list-style: none; background: var(--panel); }
.thread-items li { padding-left: 32px; border-bottom-color: transparent; }
.thread-count {
  display: inline-block; margin-left: 6px; padding: 0 5px;
  min-width: 16px; height: 15px; line-height: 15px; border-radius: 8px;
  background: var(--primary-soft); color: var(--primary-soft-text);
  font-size: 10px; font-weight: 600; text-align: center; vertical-align: 1px;
}
.thread-mailbox {
  display: inline-block; margin-left: 6px; padding: 0 5px;
  border-radius: 7px; background: var(--hover); color: var(--text-muted);
  font-size: 10px; vertical-align: 1px;
}
.chevron {
  align-self: center; flex-shrink: 0;
  width: 22px; height: 22px; padding: 0; line-height: 1;
  background: transparent; color: var(--text-muted);
  font-size: 15px; transition: transform 0.15s, background 0.15s;
}
.chevron:hover { background: var(--hover); color: var(--text); }
.chevron.open { transform: rotate(90deg); }
.dot { width: 6px; height: 6px; border-radius: 50%; margin-top: 7px; flex-shrink: 0; background: transparent; }
.msg-row.unread .dot, .thread-items li.unread .dot { background: var(--primary); }
.msg-main { min-width: 0; flex: 1; }
.msg-main .row { display: flex; align-items: baseline; gap: 8px; }
.from { font-size: 13px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.date { margin-left: auto; font-size: 11px; color: var(--text-muted); flex-shrink: 0; }
.subject { font-size: 13px; margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.empty { padding: 24px 16px; font-size: 13px; color: var(--text-muted); text-align: center; }
.more { margin: 12px auto 20px; padding: 6px 16px; font-size: 12px; border: 1px solid var(--border); border-radius: 14px; color: var(--text-muted); background: var(--surface); }
.more:hover { background: var(--hover); }
.reader { flex: 1; display: flex; flex-direction: column; min-height: 0; }
.reader-meta {
  display: flex; flex-direction: column; gap: 5px;
  padding: 8px 16px; border-bottom: 1px solid var(--divider); font-size: 12px;
  flex-shrink: 0;
}
.reader-meta .muted { color: var(--text-muted); }
.meta-row { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.meta-head { flex-wrap: wrap; }
.meta-label { flex-shrink: 0; color: var(--text-muted); }
.meta-from { font-weight: 600; }
.reader-actions {
  display: flex; flex-wrap: wrap; align-items: center; gap: 6px;
  padding: 6px 16px; border-bottom: 1px solid var(--divider);
}
.move-select {
  padding: 3px 6px; font-size: 12px; border: 1px solid var(--border);
  border-radius: 6px; background: var(--surface); color: var(--text);
  max-width: 160px;
}
.ghost.danger { color: var(--danger); }
.ghost:disabled { opacity: 0.5; cursor: default; }
.mail-calendar-note {
  margin: 8px 16px 0; padding: 7px 10px; border-radius: 8px;
  background: var(--hover); border: 1px solid var(--border);
  font-size: 12px; color: var(--text);
  display: flex; align-items: center; gap: 8px;
}
.mail-calendar-note .note-text { flex: 1; min-width: 0; }
.mail-calendar-note.link { cursor: pointer; }
.mail-calendar-note.link .note-text {
  color: var(--link);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.mail-calendar-note.link:hover { border-color: var(--link); background: var(--surface); }
.mail-calendar-note.link:hover .note-text { text-decoration-thickness: 2px; }
.mail-calendar-note.link:focus-visible { outline: 2px solid var(--link); outline-offset: 1px; }
.mail-calendar-note .note-link { flex-shrink: 0; color: var(--link); font-weight: 600; }
.mail-calendar-note.error { border-color: var(--danger); color: var(--danger); }
.attach-bar {
  display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 16px;
  border-bottom: 1px solid var(--divider); flex-shrink: 0;
}
.attach-chip {
  display: flex; align-items: center; max-width: 280px;
  border: 1px solid var(--border); border-radius: 14px;
  background: var(--surface); overflow: hidden;
}
.attach-main {
  display: flex; align-items: center; gap: 6px; min-width: 0;
  padding: 5px 4px 5px 10px; border-radius: 14px 0 0 14px;
  font-size: 12px; color: var(--text); background: transparent;
}
.attach-main:hover:not(:disabled) { background: var(--hover); }
.attach-main:disabled { opacity: 0.55; }
.attach-save {
  flex: none; width: 26px; height: 26px; display: inline-flex; align-items: center; justify-content: center;
  padding: 0; margin-right: 2px; border-radius: 50%; background: transparent; color: var(--text-muted);
}
.attach-save:hover:not(:disabled) { background: var(--hover); color: var(--text); }
.attach-save:disabled { opacity: 0.45; }
.attach-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.attach-size { color: var(--text-muted); font-size: 11px; flex-shrink: 0; }
.mail-html { flex: 1; min-height: 0; width: 100%; border: 0; background: var(--mail-paper); }
/* 正文链接右键菜单：原生菜单的“打开链接”在沙箱 iframe 里不生效，这里自绘一个。 */
.menu-mask { position: fixed; inset: 0; z-index: 90; }
.link-menu {
  position: fixed; z-index: 91; min-width: 168px; padding: 4px;
  display: flex; flex-direction: column; gap: 2px;
  background: var(--panel); border: 1px solid var(--border);
  border-radius: 8px; box-shadow: var(--shadow-2);
}
.link-menu button {
  display: block; width: 100%; padding: 7px 10px; border-radius: 5px; text-align: left;
  font-size: 12px; color: var(--text); background: transparent;
}
.link-menu button:hover { background: var(--hover); }
.mail-text {
  flex: 1; min-height: 0; margin: 0; padding: 16px; overflow: auto;
  font: 13px/1.7 -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif;
  white-space: pre-wrap; word-break: break-word;
}
.plain-link {
  color: var(--link); text-decoration: underline; text-underline-offset: 2px;
  word-break: break-all; cursor: pointer;
}
.ghost { padding: 4px 10px; font-size: 12px; border: 1px solid var(--border); border-radius: 6px; color: var(--text); background: var(--surface); }
.ghost:hover { background: var(--hover); }
.primary { padding: 6px 16px; font-size: 13px; border-radius: 6px; background: var(--primary); color: #fff; }
.primary:hover { background: var(--primary-hover); }
.modal-backdrop {
  position: fixed; inset: 0; z-index: 80; background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
}
.modal {
  width: 380px; max-height: 86vh; overflow-y: auto; background: var(--surface);
  border-radius: 12px; box-shadow: var(--shadow-2); padding: 18px 20px;
  display: flex; flex-direction: column; gap: 10px;
}
.modal h3 { font-size: 15px; font-weight: 600; }
.modal.mail-setup { width: 520px; }
.modal.forward-choice { width: 440px; }
.forward-attach-list {
  display: flex; flex-direction: column; gap: 4px; max-height: 180px; overflow-y: auto;
  padding: 8px; border-radius: 8px; background: var(--bg-subtle); list-style: none;
}
.forward-attach-list li { display: flex; align-items: center; gap: 6px; min-width: 0; font-size: 12px; }
.forward-attach-list .attach-name { flex: 1; }
.forward-error { color: var(--danger); }
.signature-field { display: flex; flex-direction: column; gap: 5px; }
.signature-label { font-size: 12px; color: var(--text-muted); }
.signature-error { color: var(--danger); }
.modal label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--text-muted); }
.modal input, .modal textarea {
  border: 1px solid var(--border); border-radius: 6px; padding: 7px 9px;
  font-size: 13px; color: var(--text); background: var(--surface);
}
.modal input:focus, .modal textarea:focus { border-color: var(--primary); outline: none; }
.modal textarea { resize: vertical; font-family: inherit; }
.hint { font-size: 11px; color: var(--text-muted); line-height: 1.5; }
.advanced summary { font-size: 12px; color: var(--text-muted); cursor: pointer; }
.grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 6px; }
.actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }

/* 邮件主界面：统一的卡片、工具条与列表密度。 */
.compose-entry { padding: 10px 10px 8px; border-bottom: 1px solid var(--divider); }
.compose-button {
  width: 100%; min-height: 34px; display: flex; align-items: center; justify-content: center; gap: 7px;
  padding: 7px 12px; border-radius: 8px; background: var(--primary); color: var(--mail-paper);
  font-size: 13px; font-weight: 600; transition: background 0.16s ease, transform 0.16s ease;
}
.compose-button:hover:not(:disabled) { background: var(--primary-hover); }
.compose-button:active:not(:disabled) { transform: translateY(1px); }
.compose-button:disabled { opacity: 0.5; cursor: default; }
.folder-list { padding: 6px; }
.folder-list li {
  min-height: 34px; margin: 1px 0; padding: 7px 9px; gap: 8px; border-radius: 7px;
  transition: background 0.14s ease, color 0.14s ease;
}
.folder-list li.empty { padding-inline: 10px; }
.folder-icon { width: 16px; height: 16px; color: var(--text-muted); }
.folder-list li.active .folder-icon { color: var(--primary-soft-text); }
.folder-badge { color: var(--mail-paper); }
.folder-badge.muted { color: var(--text-muted); }
.draft-section { background: var(--bg-subtle); }
.draft-head { padding: 9px 12px 5px; font-weight: 600; }
.draft-list li { margin: 0 6px; padding: 6px 7px; border-radius: 6px; }
.folder-footer { padding: 8px 10px; background: var(--bg-subtle); }
.folder-footer .link {
  width: 24px; height: 24px; display: inline-flex; align-items: center; justify-content: center;
  flex: none; padding: 0; border-radius: 5px; color: var(--text-muted); background: transparent;
}
.folder-footer .link:hover { color: var(--text); background: var(--hover); }

.mail-header { background: var(--surface); }
.list-tools {
  flex-shrink: 0; display: flex; flex-direction: column; gap: 7px; padding: 8px 10px;
  border-bottom: 1px solid var(--divider); background: var(--bg-subtle);
}
.list-search {
  height: 30px; display: flex; align-items: center; gap: 6px; padding: 0 7px;
  border: 1px solid var(--border); border-radius: 7px; background: var(--surface); color: var(--text-muted);
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}
.list-search:focus-within { border-color: var(--primary); box-shadow: 0 0 0 2px var(--primary-soft); }
.list-search input {
  min-width: 0; flex: 1; height: 100%; padding: 0; border: 0; outline: 0;
  background: transparent; color: var(--text); font-size: 12px;
}
.list-search input::-webkit-search-cancel-button { display: none; }
.search-clear {
  width: 20px; height: 20px; flex: none; display: inline-flex; align-items: center; justify-content: center;
  padding: 0; border-radius: 50%; background: transparent; color: var(--text-muted);
}
.search-clear:hover { background: var(--hover); color: var(--text); }
.view-toggles { display: flex; align-items: center; gap: 5px; min-width: 0; }
.tool-toggle {
  min-width: 0; height: 26px; display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  padding: 3px 7px; border: 1px solid transparent; border-radius: 6px;
  background: transparent; color: var(--text-muted); font-size: 11px; white-space: nowrap;
  transition: background 0.14s ease, color 0.14s ease;
}
.tool-toggle:hover { background: var(--hover); color: var(--text); }
.tool-toggle.active { background: var(--primary-soft); color: var(--primary-soft-text); }
.tool-toggle .app-icon { width: 13px; height: 13px; }
.density-toggle { margin-left: auto; }
.unread-filter-dot { width: 6px; height: 6px; flex: none; border-radius: 50%; background: currentColor; }
.list-wrap { outline: none; overscroll-behavior: contain; }
.list-wrap:focus-visible { box-shadow: inset 0 0 0 2px var(--primary-soft); }
.date-group {
  position: sticky; top: 0; z-index: 4; height: 26px; display: flex; align-items: center;
  padding: 0 12px; border-bottom: 1px solid var(--divider); background: var(--bg-subtle);
  color: var(--text-muted); font-size: 10px; font-weight: 600; letter-spacing: 0.04em;
}
.date-group span { padding: 2px 6px; border-radius: 5px; background: var(--surface-2); }
.msg-row, .thread-items li {
  align-items: center; min-height: 62px; padding: 9px 10px 9px 12px;
  transition: background 0.12s ease, box-shadow 0.12s ease;
}
.mail-avatar {
  width: 32px; height: 32px; flex: 0 0 32px; display: inline-flex; align-items: center; justify-content: center;
  border-radius: 50%; font-size: 13px; font-weight: 700; line-height: 1; user-select: none;
}
.msg-row .dot { margin-top: 0; }
.msg-row.keyboard-active { box-shadow: inset 2px 0 var(--primary); }
.msg-row.chosen.keyboard-active, .thread-items li.chosen { box-shadow: inset 3px 0 var(--primary); }
.msg-row.threaded .msg-main { padding-right: 20px; }
.row-quick {
  position: absolute; top: 7px; right: 7px; z-index: 2; display: flex; align-items: center; gap: 1px;
  padding: 1px; border-radius: 5px; background: var(--surface); box-shadow: var(--shadow-1);
  opacity: 0; pointer-events: none; transition: opacity 0.12s ease;
}
.msg-row.threaded .row-quick { right: 36px; }
.msg-row:hover .row-quick, .msg-row:focus-within .row-quick,
.thread-items li:hover .row-quick, .thread-items li:focus-within .row-quick {
  opacity: 1; pointer-events: auto;
}
.row-action, .row-quick .row-delete {
  position: static; width: 20px; height: 20px; flex: 0 0 20px; display: inline-flex;
  align-items: center; justify-content: center; align-self: auto; padding: 0; border-radius: 4px;
  background: transparent; color: var(--text-muted); opacity: 1; pointer-events: auto;
}
.row-action .app-icon { width: 12px; height: 12px; }
.row-action:hover:not(:disabled) { background: var(--hover); color: var(--text); }
.row-quick .row-delete:hover:not(:disabled) { color: var(--danger); background: var(--danger-soft); }
.row-action:disabled, .row-quick .row-delete:disabled { opacity: 0.35; }
.msg-row .from, .thread-items .from { font-weight: 500; }
.msg-row.unread .from, .msg-row.unread .subject { font-weight: 700; }
.msg-row.active .mail-avatar { box-shadow: 0 0 0 2px var(--primary-soft); }
.thread-items li { min-height: 52px; padding-left: 38px; }
.thread-items .row-quick { top: 5px; }
.thread-items li .dot { margin-top: 0; }
.list-column.compact .msg-row { min-height: 50px; padding-block: 6px; }
.list-column.compact .mail-avatar { width: 28px; height: 28px; flex-basis: 28px; font-size: 12px; }
.list-column.compact .subject { margin-top: 0; font-size: 12px; }
.list-column.compact .from { font-size: 12px; }
.list-column.compact .thread-items li { min-height: 44px; padding-block: 5px; }
.list-column.compact .date-group { height: 23px; }
.list-empty { margin: auto 0; }
.list-empty p { margin: 0; }
.list-empty .more { display: block; margin: 10px auto 0; }

.reader-column { background: var(--bg-subtle); }
.reader { overflow: hidden; }
.reader-card {
  flex-shrink: 0; margin: 12px 14px 0; padding: 15px 16px 13px;
  border: 1px solid var(--border); border-radius: 10px 10px 0 0; background: var(--surface);
}
.reader-subject {
  margin-bottom: 13px; color: var(--text); font-size: 18px; font-weight: 650; line-height: 1.4;
  overflow-wrap: anywhere;
}
.sender-card { display: flex; align-items: flex-start; gap: 10px; min-width: 0; }
.sender-avatar { width: 36px; height: 36px; flex-basis: 36px; margin-top: 1px; font-size: 14px; }
.sender-main { min-width: 0; flex: 1; }
.sender-line { min-width: 0; display: flex; align-items: baseline; gap: 10px; }
.meta-from { min-width: 0; font-weight: 600; }
.sender-date { margin-left: auto; flex: none; color: var(--text-muted); font-size: 11px; }
.recipient-block { display: flex; flex-wrap: wrap; align-items: baseline; gap: 5px; margin-top: 5px; min-width: 0; }
.recipient-toggle {
  display: inline-flex; align-items: center; gap: 2px; flex: none; padding: 0;
  background: transparent; color: var(--text-muted); font-size: 11px;
}
.recipient-toggle:hover { background: transparent; color: var(--text); }
.recipient-toggle .app-icon { width: 12px; height: 12px; transition: transform 0.15s ease; }
.recipient-toggle .app-icon.open { transform: rotate(90deg); }
.recipient-preview { min-width: 0; color: var(--text-muted); }
.recipient-details { flex: 1 0 100%; display: flex; flex-direction: column; gap: 5px; padding-top: 3px; }
.meta-row { display: flex; align-items: baseline; gap: 8px; min-width: 0; font-size: 12px; }
.meta-label { flex-shrink: 0; color: var(--text-muted); }
.reader-actions {
  flex-shrink: 0; justify-content: space-between; gap: 8px; margin: 0 14px; padding: 8px 10px;
  border: 1px solid var(--border); border-top: 0; border-radius: 0 0 10px 10px; background: var(--surface);
}
.action-group, .move-control { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; min-width: 0; }
.reader-actions .ghost {
  min-height: 28px; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  padding: 4px 8px; border-color: transparent; background: transparent; color: var(--text-muted);
}
.reader-actions .ghost:hover:not(:disabled) { border-color: var(--border); background: var(--hover); color: var(--text); }
.reader-actions .ghost.danger:hover:not(:disabled) { background: var(--danger-soft); color: var(--danger); }
.move-control { flex-wrap: nowrap; }
.move-select { height: 28px; max-width: 132px; padding: 3px 6px; }
.mail-calendar-note { flex-shrink: 0; margin: 10px 14px 0; background: var(--surface); }
.attach-bar { margin: 0 14px; padding: 10px 0; border-bottom: 0; }
.attach-chip { background: var(--surface); }
.mail-html { margin-top: 10px; }
.mail-text {
  margin: 10px 0 0; background: var(--mail-paper); color: var(--mail-ink);
  font: 13px/1.7 -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif;
}
.primary { color: var(--mail-paper); }

@media (max-width: 1100px) {
  .reader-actions .ghost span { display: none; }
  .reader-subject { font-size: 16px; }
}

@media (prefers-reduced-motion: reduce) {
  .compose-button, .folder-list li, .list-search, .tool-toggle, .msg-row, .thread-items li,
  .row-quick, .recipient-toggle .app-icon, .chevron { transition: none; }
}
</style>
