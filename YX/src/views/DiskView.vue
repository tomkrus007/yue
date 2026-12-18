<template>
  <div class="disk-layout" @dragover.prevent @drop.prevent>
    <SideNav active="disk" />

    <!-- 盘列表 -->
    <aside class="drive-panel">
      <div class="panel-header" data-tauri-drag-region="deep"><h3>云盘</h3></div>
      <ul class="drive-list">
        <li
          v-for="d in disk.drives"
          :key="d.id"
          :class="{ active: disk.currentDrive?.id === d.id }"
          @click="onOpenDrive(d)"
        >
          <span class="drive-icon">{{ driveIcon(d.kind) }}</span>
          <span>{{ d.name }}</span>
        </li>
        <li v-if="disk.drives.length === 0" class="empty">加载中…</li>
      </ul>
    </aside>

    <main
      class="disk-main"
      @dragenter.prevent="dragging = true"
      @dragover.prevent="dragging = true"
      @dragleave="onDragLeave"
      @drop.prevent="onDrop"
    >
      <header class="disk-header" data-tauri-drag-region="deep">
        <!-- 导航区：前进/后退/上一级 + 路径面包屑 -->
        <div class="nav-bar">
          <div class="nav-history">
            <button
              class="action-btn nav-history-btn"
              :disabled="!canGoBack"
              :title="disk.searchKeyword ? '退出搜索' : '后退'"
              aria-label="后退"
              @click="goBack"
            >
              ← 后退
            </button>
            <button
              class="action-btn nav-history-btn"
              :disabled="!canGoForward"
              title="前进"
              aria-label="前进"
              @click="goForward"
            >
              前进 →
            </button>
            <button
              class="action-btn nav-history-btn"
              :disabled="!canGoUp"
              title="上一级"
              aria-label="上一级"
              @click="goUp"
            >
              ↑ 上一级
            </button>
          </div>
          <div class="nav-group">
            <nav ref="crumbBar" class="crumbs" aria-label="目录路径">
              <template v-for="(c, i) in disk.trail" :key="i">
                <span v-if="i > 0" class="crumb-sep" aria-hidden="true">›</span>
                <span
                  v-if="i === disk.trail.length - 1"
                  class="crumb current"
                  aria-current="page"
                  :title="c.name"
                >
                  <span v-if="i === 0" class="crumb-root-icon" aria-hidden="true">📁</span>
                  <span class="crumb-text">{{ c.name }}</span>
                </span>
                <button
                  v-else
                  :class="['crumb', { root: i === 0 }]"
                  :title="`回到「${c.name}」`"
                  @click="onJumpTo(i)"
                >
                  <span v-if="i === 0" class="crumb-root-icon" aria-hidden="true">📁</span>
                  <span class="crumb-text">{{ c.name }}</span>
                </button>
              </template>
            </nav>
          </div>

          <!-- 操作区：与导航分开，上传是主操作 -->
          <div class="action-group">
            <span v-if="activeUploads" class="upload-note">{{ activeUploads }} 个上传中</span>
            <button
              class="action-btn"
              :class="{ 'sync-active-btn': diskSync.isSyncing || activeSyncCount > 0 }"
              :title="syncButtonTitle"
              @click="diskSync.openManager()"
            >
              {{ syncButtonLabel }}
            </button>
            <button class="action-btn" @click="recentOpen = true">最近使用</button>
            <button class="action-btn" @click="collectOpen = true">收藏</button>
            <button
              class="action-btn"
              :disabled="!quotaAvailable"
              :title="quotaButtonTitle"
              @click="quotaOpen = true"
            >
              配额
            </button>
            <button
              class="action-btn"
              :disabled="!trashAvailable || !trashReady"
              :title="trashButtonTitle"
              @click="trashOpen = true"
            >
              回收站
            </button>
            <button class="action-btn" @click="onRefresh">刷新</button>
            <template v-if="canWrite">
              <button class="action-btn" :disabled="!disk.currentDirId" @click="toggleMkdir">
                + 新建目录
              </button>
              <button
                class="action-btn"
                :disabled="!disk.currentDirId"
                title="新建空白协作文档"
                @click="blankDocOpen = true"
              >
                新建文档
              </button>
              <button
                class="action-btn primary-action"
                :disabled="!disk.currentDirId"
                @click="pickUpload"
              >
                上传文件
              </button>
              <button
                class="action-btn"
                :disabled="!disk.currentDirId || pickingDirectory"
                @click="pickUploadDirectory"
              >
                {{ pickingDirectory ? '扫描中…' : '上传目录' }}
              </button>
              <input ref="uploadInput" type="file" multiple hidden @change="onUploadChange" />
            </template>
            <button
              v-if="currentShareRef"
              class="action-btn"
              title="转存当前分享内容到指定目录"
              @click="askTransfer(currentShareRef)"
            >
              转存分享
            </button>
          </div>
        </div>
        <div v-if="isShareRoot" class="share-hint">别人分享给我的文件与目录；目录可直接进入浏览。</div>
        <div v-if="isMyShareRoot" class="share-hint">我发出的外链与内部共享；可编辑有效期/权限、复制链接或取消共享。</div>
        <div v-if="disk.currentShareId" class="share-hint">正在浏览分享内容：{{ currentShareRef?.title || disk.currentPath }}</div>
        <div class="search-area">
          <div class="search-bar">
            <input
              v-model="keyword"
              :placeholder="filterPlaceholder"
              @keydown.esc="keyword = ''"
              @keydown.enter="onGlobalSearch"
            />
            <template v-if="canServerSearch">
              <select v-model.number="disk.searchType" @change="onSearchOptionChange">
                <option :value="1">文件名</option>
                <option :value="2">全文</option>
              </select>
              <select v-model="disk.searchScope" @change="onSearchOptionChange">
                <option value="all">整个云盘</option>
                <option value="current" :disabled="!disk.currentDirId">当前文件夹</option>
              </select>
              <button class="small" :disabled="!keyword.trim()" @click="onGlobalSearch">
                {{ disk.searchScope === 'current' ? '搜索当前文件夹' : '全盘搜索' }}
              </button>
              <button
                class="secondary small"
                :class="{ 'filter-toggle-active': filterPanelOpen || activeFilterCount > 0 }"
                :aria-expanded="filterPanelOpen"
                title="高级搜索筛选"
                @click="filterPanelOpen = !filterPanelOpen"
              >
                筛选<span v-if="activeFilterCount" class="filter-count">{{ activeFilterCount }}</span>
              </button>
            </template>
            <button v-if="isMyShareRoot" class="secondary small" :disabled="disk.loading" @click="onClearInvalid">清理失效</button>
          </div>
          <div v-if="canServerSearch && filterPanelOpen" class="filter-panel">
            <div class="filter-head">
              <span class="filter-title">高级筛选</span>
              <span v-if="activeFilterCount" class="filter-badge">已启用 {{ activeFilterCount }} 项</span>
              <span class="filter-spacer"></span>
              <button class="secondary small" @click="onClearFilters">清除筛选</button>
              <button class="small" @click="onApplyFilters">应用筛选</button>
            </div>
            <div class="filter-grid">
              <label class="filter-field">
                <span>扩展名</span>
                <input
                  v-model="filterExt"
                  placeholder="如 doc,pdf（逗号分隔）"
                  @keydown.enter.prevent="onApplyFilters"
                />
              </label>
              <label class="filter-field">
                <span>开始日期</span>
                <input v-model="filterStartDate" type="date" />
              </label>
              <label class="filter-field">
                <span>结束日期</span>
                <input v-model="filterEndDate" type="date" />
              </label>
              <label class="filter-field">
                <span>最小大小（MB）</span>
                <input
                  v-model="filterMinSize"
                  type="number"
                  min="0"
                  step="any"
                  placeholder="最小"
                  @keydown.enter.prevent="onApplyFilters"
                />
              </label>
              <label class="filter-field">
                <span>最大大小（MB）</span>
                <input
                  v-model="filterMaxSize"
                  type="number"
                  min="0"
                  step="any"
                  placeholder="最大"
                  @keydown.enter.prevent="onApplyFilters"
                />
              </label>
              <label class="filter-field">
                <span>创建人</span>
                <input
                  v-model="filterCreateUsers"
                  placeholder="多个用逗号分隔"
                  @keydown.enter.prevent="onApplyFilters"
                />
              </label>
              <label class="filter-field">
                <span>更新人</span>
                <input
                  v-model="filterUpdateUsers"
                  placeholder="多个用逗号分隔"
                  @keydown.enter.prevent="onApplyFilters"
                />
              </label>
            </div>
            <div class="filter-hint">
              筛选条件作用于全盘/当前文件夹搜索；本地目录关键词筛选不受影响。
            </div>
          </div>
        </div>
      </header>

      <div v-if="showMkdir && canWrite" class="mkdir-bar">
        <input ref="mkdirInput" v-model="mkdirName" placeholder="新目录名" @keydown.enter="onMkdir" />
        <button class="small" @click="onMkdir">创建</button>
      </div>

      <!-- 目录下载：整棵树保存到本机下载目录 -->
      <div v-if="disk.dirDownload" class="dir-download-bar">
        <template v-if="disk.dirDownload.phase === 'scanning'">
          <span>正在统计「{{ disk.dirDownload.name }}」中的文件…</span>
          <button class="secondary small" @click="disk.cancelDirDownload()">取消</button>
        </template>
        <template v-else-if="disk.dirDownload.phase === 'downloading'">
          <span>
            正在下载「{{ disk.dirDownload.name }}」：{{ disk.dirDownload.done }} / {{ disk.dirDownload.total }} 个文件
          </span>
          <span v-if="disk.dirDownload.current" class="dir-download-current">{{ disk.dirDownload.current }}</span>
          <span v-if="disk.dirDownload.failed" class="dir-download-failed" :title="dirDownloadFailures">{{ disk.dirDownload.failed }} 个失败</span>
          <button class="secondary small" @click="disk.cancelDirDownload()">取消</button>
        </template>
        <template v-else>
          <span v-if="disk.dirDownload.phase === 'done'" :title="dirDownloadFailures">
            已下载「{{ disk.dirDownload.name }}」到下载目录（{{ disk.dirDownload.done }} 个文件<template v-if="disk.dirDownload.failed">，{{ disk.dirDownload.failed }} 个失败</template>）
          </span>
          <span v-else-if="disk.dirDownload.phase === 'cancelled'">
            已取消「{{ disk.dirDownload.name }}」的下载
          </span>
          <span v-else class="dir-download-failed">
            下载「{{ disk.dirDownload.name }}」失败：{{ disk.dirDownload.error }}
          </span>
          <button v-if="disk.dirDownload.phase === 'done'" class="small" @click="disk.openDownloadFolder()">
            打开文件夹
          </button>
          <button class="secondary small" @click="disk.dismissDirDownload()">关闭</button>
        </template>
      </div>

      <div v-if="disk.error" class="error">{{ disk.error }}</div>
      <div v-if="notice" class="notice">
        {{ notice }}
        <button class="link-btn" @click="notice = ''">知道了</button>
      </div>

      <div v-if="!disk.loading" class="list-meta">
        <span class="count-text">{{ countText }}</span>
        <button v-if="hasFilter" class="link-btn" @click="keyword = ''">清除筛选</button>
        <button v-if="disk.searchKeyword" class="link-btn" @click="onExitSearch">退出搜索</button>
        <div v-if="showFileToolbar" class="list-tools">
          <label class="sort-control" :title="sortDisabledReason || '目录排序'">
            <span>排序</span>
            <select
              :value="disk.sortKey"
              :disabled="sortDisabled"
              aria-label="排序字段"
              @change="onSortKeyChange"
            >
              <option value="name">名称</option>
              <option value="updatedAt">修改时间</option>
              <option value="size">大小</option>
            </select>
            <select
              :value="disk.sortDir"
              :disabled="sortDisabled"
              aria-label="排序方向"
              @change="onSortDirChange"
            >
              <option value="asc">升序</option>
              <option value="desc">降序</option>
            </select>
          </label>
          <span v-if="sortDisabledReason" class="sort-hint">{{ sortDisabledReason }}</span>
          <div class="view-switch" role="group" aria-label="视图模式">
            <button
              class="view-btn"
              :class="{ active: viewMode === 'list' }"
              title="列表视图"
              @click="setViewMode('list')"
            >
              列表
            </button>
            <button
              class="view-btn"
              :class="{ active: viewMode === 'grid' }"
              title="图标（网格）视图"
              @click="setViewMode('grid')"
            >
              图标
            </button>
            <button
              class="view-btn"
              :class="{ active: viewMode === 'columns' }"
              title="三栏视图"
              @click="setViewMode('columns')"
            >
              三栏
            </button>
          </div>
        </div>
      </div>

      <!-- 批量操作工具栏：选中文件/目录后置顶显示 -->
      <div v-if="showBatchBar" class="batch-bar">
        <span class="batch-count">已选 {{ selectedFiles.length }} 项</span>
        <div class="batch-actions">
          <button class="secondary small" @click="clearSelection">取消选择</button>
          <button
            class="secondary small"
            :disabled="batchDownloadDisabled || batchBusy"
            :title="batchDownloadDisabled ? '所选条目中包含不可下载的内容' : '打包下载所选条目'"
            @click="onBatchDownload"
          >
            批量下载
          </button>
          <button
            v-if="showBatchCollect"
            class="secondary small"
            :disabled="batchCollectDisabled || batchBusy"
            :title="batchCollectDisabled ? '所选条目中包含不可收藏的内容' : '收藏所选条目'"
            @click="onBatchCollect"
          >
            {{ batchCollecting ? '收藏中…' : '批量收藏' }}
          </button>
          <template v-if="isNormalFilesContext">
            <button
              class="secondary small"
              :disabled="batchDeleteDisabled || batchBusy"
              :title="batchDeleteDisabled ? '所选条目中包含不可删除的内容' : '删除所选条目'"
              @click="askBatchDelete"
            >
              批量删除
            </button>
            <button
              class="secondary small"
              :disabled="batchMoveCopyDisabled || batchBusy"
              :title="batchMoveCopyDisabled ? '所选条目中包含不可移动/复制的内容' : '移动所选条目'"
              @click="onBatchMoveCopy('move')"
            >
              批量移动
            </button>
            <button
              class="secondary small"
              :disabled="batchMoveCopyDisabled || batchBusy"
              :title="batchMoveCopyDisabled ? '所选条目中包含不可移动/复制的内容' : '复制所选条目'"
              @click="onBatchMoveCopy('copy')"
            >
              批量复制
            </button>
            <button
              class="secondary small"
              :disabled="batchShareDisabled || batchBusy"
              :title="batchShareDisabled ? '所选条目中包含不可分享的内容' : '分享所选条目'"
              @click="onBatchShare"
            >
              批量分享
            </button>
          </template>
        </div>
      </div>

      <div class="file-list">
        <div v-if="disk.loading" class="loading">加载中…</div>

        <!-- 团队、部门入口列表 -->
        <table v-else-if="disk.subEntries.length > 0">
          <thead><tr><th>{{ subEntryLabel() }}</th><th>类型</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-for="t in visibleSubEntries" :key="t.id" @dblclick="onEnterTeam(t)">
              <td class="name">
                <span class="f-icon">👥</span>{{ t.name }}
              </td>
              <td>{{ subEntryLabel() }}</td>
              <td class="ops"><button class="small" @click.stop="onEnterTeam(t)">进入</button></td>
            </tr>
            <tr v-if="visibleSubEntries.length === 0">
              <td colspan="3" class="empty">{{ emptyHint }}</td>
            </tr>
          </tbody>
        </table>

        <!-- 我的共享：我发出的分享 -->
        <table v-else-if="isMyShareRoot" class="share-table">
          <thead>
            <tr><th>名称</th><th>形式</th><th>有效期</th><th>状态</th><th>操作</th></tr>
          </thead>
          <tbody>
            <tr v-for="s in visibleMyShares" :key="s.id">
              <td class="name">
                <span class="f-icon">{{ shareIcon(s) }}</span>
                {{ s.title }}
              </td>
              <td class="nowrap">{{ shareTypeLabel(s) }}</td>
              <td class="nowrap">{{ shareExpireText(s) }}</td>
              <td class="nowrap">{{ shareStatusText(s) }}</td>
              <td class="ops">
                <template v-if="isShareValid(s)">
                  <button v-if="s.shareType !== 'S'" class="small" @click.stop="onCopyShareLink(s)">复制链接</button>
                  <button class="secondary small" @click.stop="onEditShare(s)">编辑</button>
                  <button class="secondary small" @click.stop="onViewShareItems(s)">查看内容</button>
                  <button class="secondary small" @click.stop="onOpenSharePage(s)">分享页</button>
                </template>
                <button
                  class="secondary small"
                  @click.stop="onProperties({ id: s.resourceId || s.id, name: s.title, type: s.resourceType })"
                >
                  属性
                </button>
                <button class="secondary small danger-btn" @click.stop="askRevoke(s)">取消共享</button>
              </td>
            </tr>
            <tr v-if="visibleMyShares.length === 0">
              <td colspan="5" class="empty">{{ hasFilter ? emptyHint : '暂无我发出的共享' }}</td>
            </tr>
          </tbody>
        </table>

        <!-- 共享给我：收到的分享 -->
        <table v-else-if="isShareRoot" class="share-table">
          <thead>
            <tr><th>名称</th><th>分享人</th><th>类型</th><th>有效期</th><th>操作</th></tr>
          </thead>
          <tbody>
            <tr v-for="s in visibleShares" :key="s.id" @dblclick="onOpenShare(s)">
              <td class="name">
                <span class="f-icon">{{ s.resourceType === 'D' ? '📁' : iconFor(extOf(s.title)) }}</span>
                {{ s.title }}
                <span v-if="!isShareValid(s)" class="invalid-tag">已失效</span>
              </td>
              <td class="nowrap">{{ s.creatorName || '-' }}</td>
              <td class="nowrap">{{ s.resourceType === 'D' ? '目录' : (extOf(s.title) || '文件') }}</td>
              <td class="nowrap">{{ fmtExpire(s.expireDate) }}</td>
              <td class="ops">
                <template v-if="isShareValid(s) && s.resourceType === 'D'">
                  <button class="small" @click.stop="onOpenShare(s)">进入</button>
                  <button v-if="s.permissions?.downloadable !== false" class="secondary small" @click.stop="onDownloadShareDir(s)">下载</button>
                  <button v-if="s.permissions?.downloadable !== false" class="secondary small" @click.stop="askTransfer(s)">转存</button>
                </template>
                <template v-else-if="isShareValid(s)">
                  <button v-if="canPreviewShare(s)" class="small" @click.stop="onPreviewShare(s)">预览</button>
                  <button v-if="s.permissions?.downloadable !== false" class="secondary small" @click.stop="onDownloadShare(s)">下载</button>
                  <button v-if="s.permissions?.downloadable !== false" class="secondary small" @click.stop="askTransfer(s)">转存</button>
                </template>
                <button v-if="isShareValid(s) && s.href" class="secondary small" @click.stop="onCopyShareLink(s)">复制链接</button>
                <button v-if="isShareValid(s)" class="secondary small" @click.stop="onCollectShare(s)">收藏</button>
                <button
                  class="secondary small"
                  @click.stop="onProperties({ id: s.resourceId || s.id, name: s.title, type: s.resourceType })"
                >
                  属性
                </button>
                <button class="secondary small danger-btn" @click.stop="askRevoke(s)">删除共享</button>
              </td>
            </tr>
            <tr v-if="visibleShares.length === 0">
              <td colspan="5" class="empty">{{ hasFilter ? emptyHint : '暂无共享给我的内容' }}</td>
            </tr>
          </tbody>
        </table>

        <!-- 普通文件列表 / 共享目录内容 / 搜索结果 -->
        <template v-else>
          <table v-if="viewMode === 'list'">
            <thead>
              <tr>
                <th class="check-col">
                  <input
                    type="checkbox"
                    :checked="allVisibleSelected"
                    :indeterminate="someVisibleSelected && !allVisibleSelected"
                    :disabled="visibleFiles.length === 0"
                    aria-label="全选当前列表"
                    @change="toggleSelectAllVisible"
                  />
                </th>
                <th>名称</th>
                <th v-if="disk.searchKeyword">位置</th>
                <th>类型</th>
                <th>大小</th>
                <th>修改时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="f in visibleFiles"
                :key="f.id"
                :class="{ selected: selectedSet.has(f.id) }"
                @dblclick="onDblClick(f)"
              >
                <td class="check-col" @click.stop @dblclick.stop>
                  <input
                    type="checkbox"
                    :checked="selectedSet.has(f.id)"
                    :disabled="!f.id"
                    :aria-label="`选择 ${f.name}`"
                    @change="toggleSelect(f)"
                    @click.stop
                  />
                </td>
                <td class="name">
                  <span class="f-icon">{{ fileIcon(f) }}</span>
                  {{ f.name }}
                  <div
                    v-if="disk.searchKeyword && disk.searchType === 2 && fileSnippet(f)"
                    class="search-snippet"
                  >
                    {{ fileSnippet(f) }}
                  </div>
                </td>
                <td v-if="disk.searchKeyword" class="search-path">{{ f.path || '-' }}</td>
                <td>{{ fileTypeLabel(f) }}</td>
                <td>{{ fileSizeLabel(f) }}</td>
                <td>{{ fmtTime(f.updateTime) }}</td>
                <td class="ops" @dblclick.stop>
                  <button
                    v-for="a in fileActions(f)"
                    :key="a.key"
                    :class="a.class || 'small'"
                    :title="a.title"
                    @click.stop="onFileAction(a.key, f)"
                  >
                    {{ a.label }}
                  </button>
                </td>
              </tr>
              <tr v-if="visibleFiles.length === 0 && !disk.loading">
                <td :colspan="disk.searchKeyword ? 7 : 6" class="empty">{{ emptyHint }}</td>
              </tr>
            </tbody>
          </table>
          <template v-else>
            <div class="view-select-bar">
              <label>
                <input
                  type="checkbox"
                  :checked="allVisibleSelected"
                  :indeterminate="someVisibleSelected && !allVisibleSelected"
                  :disabled="visibleFiles.length === 0"
                  @change="toggleSelectAllVisible"
                />
                全选当前可见（{{ visibleFiles.length }}）
              </label>
            </div>
            <div v-if="visibleFiles.length === 0 && !disk.loading" class="empty">
              {{ emptyHint }}
            </div>
            <div v-else :class="viewMode === 'grid' ? 'files-grid' : 'files-columns'">
              <DiskFileCard
                v-for="f in visibleFiles"
                :key="f.id"
                :file="f"
                :selected="selectedSet.has(f.id)"
                :actions="fileActions(f)"
                :icon="fileIcon(f)"
                :type-label="fileTypeLabel(f)"
                :size-label="fileSizeLabel(f)"
                :time-label="fmtTime(f.updateTime)"
                :snippet="fileSnippet(f)"
                :path-label="f.path || '-'"
                :show-path="!!disk.searchKeyword"
                :variant="viewMode === 'grid' ? 'grid' : 'columns'"
                @toggle="toggleSelect(f)"
                @open="onDblClick(f)"
                @action="onFileAction($event, f)"
              />
            </div>
          </template>
        </template>
        <div v-if="disk.searchKeyword && disk.searchHasMore" class="load-more">
          <button
            class="secondary small"
            :disabled="disk.searchLoadingMore"
            @click="disk.loadMoreSearch()"
          >
            {{ disk.searchLoadingMore ? '加载中…' : '加载更多' }}
          </button>
          <span>已加载 {{ disk.files.length }} / {{ disk.searchTotal }}</span>
        </div>
        <div v-if="showDirLoadMore" class="load-more">
          <button
            class="secondary small"
            :disabled="disk.loadingMore"
            @click="onLoadMore"
          >
            {{ disk.loadingMore ? '加载中…' : '加载更多' }}
          </button>
          <span>已加载 {{ disk.files.length }} / {{ disk.listTotal }}</span>
        </div>
      </div>
      <div v-if="dragging" class="drop-mask">松开鼠标上传到当前目录</div>
    </main>

    <!-- macOS WebView 不支持原生 confirm()，删除确认必须在应用内完成 -->
    <div v-if="pendingDelete" class="confirm-mask" @click.self="closeDelete">
      <section
        class="confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="delete-title"
        tabindex="-1"
        @keydown.esc="closeDelete"
      >
        <h3 id="delete-title">删除{{ pendingDelete.type === 'D' ? '目录' : '文件' }}</h3>
        <p>确定删除「{{ pendingDelete.name }}」？删除后该条目会从当前目录移除。</p>
        <p v-if="deleteError" class="confirm-error" role="alert">{{ deleteError }}</p>
        <footer>
          <button class="secondary small" :disabled="deleting" @click="closeDelete">取消</button>
          <button ref="confirmButton" class="secondary small danger-btn" :disabled="deleting" @click="confirmDelete">
            {{ deleting ? '删除中…' : '确认删除' }}
          </button>
        </footer>
      </section>
    </div>
    <!-- 我发出的共享：编辑/复制链接 -->
    <ShareDialog
      v-model:open="shareOpen"
      :item="shareItem"
      :edit="shareEdit"
      @saved="onShareSaved"
    />

    <!-- 文件历史版本：查看 / 下载 / 还原 -->
    <DiskVersionDialog
      v-model:open="versionOpen"
      :item="versionItem"
      @restored="onVersionRestored"
    />

    <!-- 重命名 -->
    <DiskRenameDialog
      v-model:open="renameOpen"
      :item="renameItem"
      @renamed="onFileRenamed"
    />

    <!-- 移动 / 复制 -->
    <DiskMoveCopyDialog
      v-model:open="moveCopyOpen"
      :mode="moveCopyMode"
      :files="moveCopyFiles"
      :roots="moveCopyRoots"
      :root-dir-id="moveCopyRootDirId"
      :root-name="moveCopyRootName"
      @done="onFileOpsDone"
      @cancelled="onMoveCopyCancelled"
    />

    <!-- 回收站 -->
    <DiskTrashDialog
      v-model:open="trashOpen"
      :drive="disk.currentDrive"
      :root-id="trashRootId"
      :roots="trashRoots"
      @restored="onTrashChanged"
      @deleted="onTrashChanged"
    />

    <!-- 取消共享 / 删除收到的共享 -->
    <div v-if="pendingRevoke" class="confirm-mask" @click.self="closeRevoke">
      <section class="confirm-dialog" role="alertdialog" aria-modal="true">
        <h3>{{ (pendingRevoke.way || 1) === 1 ? '取消共享' : '删除共享' }}</h3>
        <p v-if="(pendingRevoke.way || 1) === 1">
          确定取消共享「{{ pendingRevoke.title }}」？取消后，链接将失效。
        </p>
        <p v-else>确定删除「{{ pendingRevoke.title }}」这条共享记录？</p>
        <p v-if="revokeError" class="confirm-error" role="alert">{{ revokeError }}</p>
        <footer>
          <button class="secondary small" :disabled="revoking" @click="closeRevoke">取消</button>
          <button class="secondary small danger-btn" :disabled="revoking" @click="confirmRevoke">
            {{ revoking ? '处理中…' : '确认' }}
          </button>
        </footer>
      </section>
    </div>

    <!-- 批量删除确认 -->
    <div v-if="pendingBatchDelete" class="confirm-mask" @click.self="closeBatchDelete">
      <section class="confirm-dialog" role="alertdialog" aria-modal="true">
        <h3>批量删除</h3>
        <p>
          确定删除选中的 {{ pendingBatchDelete.length }} 项？删除后这些条目会从当前目录移除。
        </p>
        <p v-if="batchDeleteError" class="confirm-error" role="alert">{{ batchDeleteError }}</p>
        <footer>
          <button class="secondary small" :disabled="batchDeleting" @click="closeBatchDelete">取消</button>
          <button
            class="secondary small danger-btn"
            :disabled="batchDeleting"
            @click="confirmBatchDelete"
          >
            {{ batchDeleting ? '删除中…' : '确认删除' }}
          </button>
        </footer>
      </section>
    </div>

    <!-- 最近使用 -->
    <DiskRecentDialog
      v-model:open="recentOpen"
      @open="onOpenRecentItem"
      @locate="onLocateRecentItem"
      @deleted="onRecentDeleted"
      @cleared="onRecentCleared"
    />

    <!-- 收藏 -->
    <DiskCollectDialog
      v-model:open="collectOpen"
      @open="onOpenCollectItem"
      @locate="onLocateCollectItem"
      @removed="onCollectRemoved"
      @groups-changed="onCollectGroupsChanged"
    />

    <!-- 空间配额 -->
    <DiskQuotaDialog
      v-model:open="quotaOpen"
      :root-id="quotaRootId"
      :dir-id="quotaDirId"
      :root-name="quotaRootName"
      @calibrated="onQuotaCalibrated"
      @applied="onQuotaApplied"
    />

    <!-- 新建空白协作文档 -->
    <DiskBlankDocDialog
      v-model:open="blankDocOpen"
      :dir-id="disk.currentDirId"
      :dir-name="currentDirName"
      @created="onBlankCreated"
    />

    <!-- 授权管理 -->
    <DiskPermissionDialog
      v-model:open="permissionOpen"
      :item="permissionItem"
      @changed="onPermissionChanged"
    />

    <!-- 属性 -->
    <DiskPropertiesDialog v-model:open="propsOpen" :item="propsItem" />

    <!-- 转存收到的分享 / 当前分享 -->
    <DiskTransferDialog
      v-model:open="transferOpen"
      :share="transferShare"
      :target-root-id="quotaPersonalRootId"
      :roots="transferRoots"
      @done="onTransferDone"
    />

    <!-- 我的共享：查看内容 / 分享页 -->
    <DiskShareItemsDialog
      v-model:open="shareItemsOpen"
      :share="shareItemsShare"
      @changed="onShareItemsChanged"
    />
    <DiskSharePageDialog
      v-model:open="sharePageOpen"
      :share="sharePageShare"
      :share-id="sharePageShare?.id"
      :share-url="sharePageShare?.href"
      :roots="transferRoots"
      @saved="onSharePageSaved"
    />

    <!-- 批量分享 -->
    <DiskBatchShareDialog
      v-model:open="batchShareOpen"
      :items="batchShareItems"
      @saved="onBatchShareSaved"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, nextTick, onMounted, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { open } from '@tauri-apps/plugin-dialog'
import { openUrl } from '@tauri-apps/plugin-opener'
import SideNav from '../components/SideNav.vue'
import ShareDialog from '../components/ShareDialog.vue'
import DiskVersionDialog from '../components/DiskVersionDialog.vue'
import DiskRenameDialog from '../components/DiskRenameDialog.vue'
import DiskMoveCopyDialog from '../components/DiskMoveCopyDialog.vue'
import DiskTrashDialog from '../components/DiskTrashDialog.vue'
import DiskRecentDialog from '../components/DiskRecentDialog.vue'
import DiskCollectDialog from '../components/DiskCollectDialog.vue'
import DiskQuotaDialog from '../components/DiskQuotaDialog.vue'
import DiskBlankDocDialog from '../components/DiskBlankDocDialog.vue'
import DiskPermissionDialog from '../components/DiskPermissionDialog.vue'
import DiskPropertiesDialog from '../components/DiskPropertiesDialog.vue'
import DiskTransferDialog from '../components/DiskTransferDialog.vue'
import DiskShareItemsDialog from '../components/DiskShareItemsDialog.vue'
import DiskSharePageDialog from '../components/DiskSharePageDialog.vue'
import DiskBatchShareDialog from '../components/DiskBatchShareDialog.vue'
import DiskFileCard from '../components/DiskFileCard.vue'
import { useAuthStore } from '../stores/auth'
import { useDiskStore, type DiskDrive, type DiskNavSnapshot } from '../stores/disk'
import { OFFICE_EXT } from '../services/pan-client'
import { useUploadStore } from '../stores/uploads'
import { type DiskFile } from '../services/disk-client'
import { authService } from '../services/auth'
import { scanLocalUploadPaths } from '../services/disk-upload'
import {
  shareInfo,
  type PanDirSortDir,
  type PanDirSortKey,
  type PanSearchFilters,
  type PanShareItem,
} from '../services/disk-pan'
import { canPreviewFile, canPreviewName } from '../services/disk-preview'
import type { TrashRootOption } from '../services/disk-trash'
import { useDiskSyncStore } from '../stores/diskSync'
import type { SyncTask } from '../services/disk-sync'
import {
  downloadZipUrl,
  shortcutLink,
  shortcutResourceId,
  zipResourceId,
  type BlankDocKind,
  type BlankFileResult,
} from '../services/disk-misc'
import {
  addCollect,
  type CollectResourceItem,
  type RecentUseItem,
} from '../services/disk-space'

const auth = useAuthStore()
const disk = useDiskStore()
const diskSync = useDiskSyncStore()
const router = useRouter()
const route = useRoute()

const keyword = ref('')
const notice = ref('')
const showMkdir = ref(false)
const mkdirName = ref('')
const uploadInput = ref<HTMLInputElement | null>(null)
const pickingDirectory = ref(false)
const uploads = useUploadStore()
const dragging = ref(false)
const isShareRoot = computed(
  () => disk.currentDrive?.kind === 'shared' && !disk.currentShareId,
)
const activeUploads = computed(
  () => uploads.tasks.filter((t) => ['queued', 'uploading', 'saving'].includes(t.status)).length,
)
const isMyShareRoot = computed(
  () => disk.currentDrive?.kind === 'myshare' && !disk.currentShareId,
)
/** 目录下载失败明细：状态条上的悬浮提示 */
const dirDownloadFailures = computed(() =>
  (disk.dirDownload?.failures || []).map((f) => `${f.name}：${f.error}`).join('\n'),
)
/** 共享给我 / 我的共享没有 pan 文档索引，不提供服务端搜索 */
const canServerSearch = computed(
  () => disk.currentDrive?.kind !== 'shared' && disk.currentDrive?.kind !== 'myshare',
)

/* ============ 本地同步入口 ============ */

/** 普通云盘（个人/团队/部门/公开文档）目录才支持同步到本地 */
const SYNCABLE_KINDS = new Set(['private', 'team', 'org', 'public'])

const syncTaskByDirId = computed(() => {
  const map = new Map<string, SyncTask>()
  for (const task of diskSync.tasks) {
    if (task.dirId) map.set(task.dirId, task)
  }
  return map
})

function syncTaskFor(f: DiskFile): SyncTask | undefined {
  return f.id ? syncTaskByDirId.value.get(f.id) : undefined
}

const activeSyncCount = computed(() => {
  const ids = new Set<string>()
  if (diskSync.runningTaskId) ids.add(diskSync.runningTaskId)
  for (const task of diskSync.tasks) {
    if (task.status === 'syncing') ids.add(task.id)
  }
  return ids.size
})

const syncButtonLabel = computed(() => {
  if (diskSync.isSyncing) {
    return activeSyncCount.value > 1
      ? `本地同步 · 同步中(${activeSyncCount.value})`
      : '本地同步 · 同步中'
  }
  if (activeSyncCount.value > 0) return `本地同步 · ${activeSyncCount.value} 个进行中`
  return '本地同步'
})

const syncButtonTitle = computed(() =>
  diskSync.isSyncing || activeSyncCount.value > 0
    ? '打开本地同步管理，查看进行中的同步任务'
    : '打开本地同步管理',
)

function canSyncDir(f: DiskFile): boolean {
  const kind = disk.currentDrive?.kind
  return (
    f.type === 'D' &&
    !!f.id &&
    !disk.currentShareId &&
    !disk.searchKeyword &&
    !!kind &&
    SYNCABLE_KINDS.has(kind)
  )
}

function onSyncDir(f: DiskFile) {
  if (!f.id) return
  if (syncTaskByDirId.value.has(f.id)) {
    diskSync.openManager()
    return
  }
  const drive = disk.currentDrive
  if (!drive) return
  diskSync.beginCreate({
    dirId: f.id,
    name: f.name,
    driveKind: drive.kind,
    serverLabel: `${drive.name || '云盘'} / ${disk.currentPath}`,
  })
}

/* ============ 回收站入口 ============ */

const trashOpen = ref(false)

const trashAvailable = computed(() => {
  const kind = disk.currentDrive?.kind
  return kind === 'private' || kind === 'team' || kind === 'org' || kind === 'public'
})

/**
 * 当前盘对应的回收站 root：
 * - 个人盘固定 private；
 * - 公开文档为分类 id（classId / trail[0].id）；
 * - 团队/部门已进入具体根时传该根 id，处于入口列表时由 subEntries 组成多根选项。
 */
const trashRootId = computed(() => {
  const drive = disk.currentDrive
  if (!drive) return ''
  if (drive.kind === 'private') return 'private'
  if (drive.kind === 'public') {
    return String(drive.classId || disk.trail[0]?.id || '')
  }
  if (drive.kind === 'team' || drive.kind === 'org') {
    return disk.trail[1]?.id || ''
  }
  return ''
})

const trashRoots = computed<TrashRootOption[]>(() => {
  const drive = disk.currentDrive
  if (!drive) return []
  if (drive.kind !== 'team' && drive.kind !== 'org') return []
  if (disk.trail[1]?.id) return []
  return disk.subEntries
    .filter((entry) => entry.type === 'D' && !!entry.id)
    .map((entry) => ({ rootId: entry.id, name: entry.name, kind: drive.kind }))
})

const trashReady = computed(() => {
  const drive = disk.currentDrive
  if (!drive) return false
  if (drive.kind === 'private') return true
  if (drive.kind === 'public') return !!trashRootId.value
  if (drive.kind === 'team' || drive.kind === 'org') {
    return !!trashRootId.value || trashRoots.value.length > 0
  }
  return false
})

const trashButtonTitle = computed(() => {
  if (!trashAvailable.value) return '共享协作没有回收站'
  if (!trashReady.value) return '请先进入一个团队/部门后再查看回收站'
  return '查看当前盘的回收站'
})

async function onTrashChanged() {
  await disk.refresh()
}

/* ============ 重命名 / 移动 / 复制 ============ */

const renameOpen = ref(false)
const renameItem = ref<DiskFile | null>(null)
const moveCopyOpen = ref(false)
const moveCopyMode = ref<'move' | 'copy'>('move')
const moveCopyFiles = ref<DiskFile[]>([])

/** 共享协作内容不可重命名/移动/复制；权限字段缺失按允许处理 */
function canEditItem(f: DiskFile): boolean {
  const kind = disk.currentDrive?.kind
  return (
    !!f.id &&
    !disk.currentShareId &&
    kind !== 'shared' &&
    kind !== 'myshare' &&
    f.permissions?.editable !== false
  )
}

function onRename(f: DiskFile) {
  renameItem.value = f
  renameOpen.value = true
}

function onMoveCopy(f: DiskFile, mode: 'move' | 'copy') {
  moveCopyMode.value = mode
  moveCopyFiles.value = [f]
  moveCopyOpen.value = true
}

async function onFileRenamed(name: string) {
  notice.value = `已重命名为「${name}」`
  await disk.refresh()
}

async function onFileOpsDone(payload: {
  mode: 'move' | 'copy'
  targetName: string
  count: number
}) {
  notice.value =
    payload.mode === 'move'
      ? `已移动 ${payload.count} 项到「${payload.targetName}」`
      : `已复制 ${payload.count} 项到「${payload.targetName}」`
  selectedIds.value = []
  await disk.refresh()
}

function onMoveCopyCancelled() {
  notice.value = '复制已取消'
}

/** 移动/复制目标根：个人盘用当前用户 id，公开文档用分类 id，团队/部门按是否已进入具体根推导 */
const moveCopyRoots = computed<Array<{ id: string; name: string }> | undefined>(() => {
  const drive = disk.currentDrive
  if (!drive) return undefined
  if ((drive.kind === 'team' || drive.kind === 'org') && !disk.trail[1]?.id) {
    const list = disk.subEntries
      .filter((entry) => entry.type === 'D' && !!entry.id)
      .map((entry) => ({ id: entry.id, name: entry.name }))
    return list.length ? list : undefined
  }
  return undefined
})

const moveCopyRootDirId = computed(() => {
  const drive = disk.currentDrive
  if (!drive) return ''
  if (drive.kind === 'private') return authService.getCurrentUserId()
  if (drive.kind === 'public') return String(drive.classId || disk.trail[0]?.id || '')
  if (drive.kind === 'team' || drive.kind === 'org') return disk.trail[1]?.id || ''
  return ''
})

const moveCopyRootName = computed(() => {
  const drive = disk.currentDrive
  if (!drive) return ''
  if (drive.kind === 'private') return drive.name || '个人盘'
  if (drive.kind === 'public') return drive.name || '公开文档'
  if (drive.kind === 'team' || drive.kind === 'org') {
    return disk.trail[1]?.name || drive.name || '目标目录'
  }
  return ''
})

/* ============ 路径导航 ============ */

/** 路径深度：面包屑每段都能跳，根段就是「回到盘根」 */
/** 只有真实可写目录才提供新建目录/上传：入口列表、共享内容都不行 */
const canWrite = computed(
  () =>
    !!disk.currentDirId &&
    !disk.currentShareId &&
    !disk.searchKeyword &&
    !isShareRoot.value &&
    !isMyShareRoot.value,
)

const crumbBar = ref<HTMLElement | null>(null)
const mkdirInput = ref<HTMLInputElement | null>(null)

/** 路径变长时把面包屑滚到最右侧，保证当前目录可见 */
watch(
  () => disk.trail.map((t) => `${t.id}/${t.name}`).join('/'),
  async () => {
    await nextTick()
    const el = crumbBar.value
    if (el) el.scrollLeft = el.scrollWidth
  },
)

/** 没有可列出的当前目录时（团队/部门入口），把搜索范围退回整个云盘 */
watch(
  () => disk.currentDirId,
  (id) => {
    if (!id && disk.searchScope === 'current') disk.searchScope = 'all'
  },
)

function toggleMkdir() {
  showMkdir.value = !showMkdir.value
  if (showMkdir.value) nextTick(() => mkdirInput.value?.focus())
}

/** 当前目录的即时筛选（不区分大小写，匹配名称或扩展名） */
const hasFilter = computed(() => keyword.value.trim().length > 0)
const filterPlaceholder = computed(() => {
  if (isMyShareRoot.value) return '筛选我发出的共享'
  if (isShareRoot.value) return '筛选共享给我的文档或目录'
  if (disk.searchKeyword) return '在搜索结果中筛选'
  return '筛选当前目录的文档或目录'
})

function matchKeyword(name: string, ext?: string, content?: string): boolean {
  const q = keyword.value.trim().toLowerCase()
  if (!q) return true
  return (
    name.toLowerCase().includes(q) ||
    (!!ext && ext.toLowerCase().includes(q)) ||
    (!!content && content.toLowerCase().includes(q))
  )
}

/** 全文搜索结果的正文片段：围绕关键词截一段，避免整段 content 撑爆列表 */
function searchSnippet(f: DiskFile): string {
  const text = String(f.content || '').replace(/\s+/g, ' ').trim()
  if (!text) return ''
  const q = disk.searchKeyword.trim().toLowerCase()
  const idx = q ? text.toLowerCase().indexOf(q) : -1
  const start = idx > 40 ? idx - 40 : 0
  const end = Math.min(text.length, start + 140)
  return (
    (start > 0 ? '…' : '') +
    text.slice(start, end) +
    (end < text.length ? '…' : '')
  )
}

const visibleFiles = computed(() =>
  disk.files.filter((f) =>
    matchKeyword(
      f.name,
      f.ext,
      disk.searchType === 2 ? f.content : undefined,
    ),
  ),
)
const visibleShares = computed(() => disk.shares.filter((s) => matchKeyword(s.title)))
const visibleMyShares = computed(() => disk.myShares.filter((s) => matchKeyword(s.title)))
const visibleSubEntries = computed(() => disk.subEntries.filter((t) => matchKeyword(t.name)))

/** 列表项数量：目录 / 我的共享 / 共享给我 / 团队入口四种形态 */
const listTotal = computed(() => {
  if (disk.subEntries.length) return disk.subEntries.length
  if (isMyShareRoot.value) return visibleMyShares.value.length
  if (isShareRoot.value) return disk.shares.length
  if (disk.searchKeyword) return disk.searchTotal
  return disk.listTotal > 0 ? disk.listTotal : disk.files.length
})
const listShown = computed(() => {
  if (disk.subEntries.length) return visibleSubEntries.value.length
  if (isMyShareRoot.value) return visibleMyShares.value.length
  if (isShareRoot.value) return visibleShares.value.length
  return visibleFiles.value.length
})

const countText = computed(() => {
  const parts: string[] = []
  if (disk.searchKeyword) {
    parts.push(
      `${disk.searchScope === 'current' ? '当前文件夹搜索' : '全盘搜索'}「${disk.searchKeyword}」`,
    )
    if (disk.searchType === 2) parts.push('全文')
    if (activeFilterCount.value) parts.push(`高级筛选 ${activeFilterCount.value} 项`)
  }
  if (hasFilter.value) parts.push(`筛选「${keyword.value.trim()}」`)
  const prefix = parts.length ? parts.join(' · ') + '：' : ''
  const size = hasFilter.value ? `${listShown.value} / ${listTotal.value}` : `${listTotal.value}`

  if (disk.searchKeyword) {
    const filtered = hasFilter.value ? `，筛选后 ${listShown.value} 项` : ''
    return `${prefix}共 ${disk.searchTotal} 项（已加载 ${disk.files.length} 项${filtered}）`
  }

  if (disk.subEntries.length) return `${prefix}共 ${size} 个${subEntryLabel()}`

  if (isMyShareRoot.value) return `${prefix}共 ${size} 项`

  if (isShareRoot.value) {
    const dirs = visibleShares.value.filter((s) => s.resourceType === 'D').length
    return `${prefix}共 ${size} 项（目录 ${dirs} · 文件 ${visibleShares.value.length - dirs}）`
  }

  const dirs = visibleFiles.value.filter((f) => f.type === 'D').length
  const fileCount = visibleFiles.value.length - dirs
  const loaded = disk.files.length
  const total = disk.listTotal > 0 ? disk.listTotal : loaded
  if (hasFilter.value) {
    return `${prefix}筛选后 ${visibleFiles.value.length} 项 / 共 ${total} 项（已加载 ${loaded} 项，目录 ${dirs} · 文件 ${fileCount}）`
  }
  if (loaded < total) {
    return `${prefix}共 ${total} 项（已加载 ${loaded} 项，目录 ${dirs} · 文件 ${fileCount}）`
  }
  return `${prefix}共 ${total} 项（目录 ${dirs} · 文件 ${fileCount}）`
})

const emptyHint = computed(() => {
  if (hasFilter.value) return `没有匹配「${keyword.value.trim()}」的条目`
  if (disk.searchKeyword) return `全盘搜索「${disk.searchKeyword}」没有结果`
  if (disk.subEntries.length) return `暂无${subEntryLabel()}`
  if (isMyShareRoot.value) return '暂无我发出的共享'
  return '空目录'
})

/* ============ 视图模式（列表 / 图标 / 三栏） ============ */

type DiskViewMode = 'list' | 'grid' | 'columns'
const VIEW_MODE_STORAGE_KEY = 'yx.disk.view.mode'

function readViewMode(): DiskViewMode {
  try {
    const raw = localStorage.getItem(VIEW_MODE_STORAGE_KEY)
    if (raw === 'grid' || raw === 'columns' || raw === 'list') return raw
  } catch {
    /* localStorage 不可用时使用默认视图 */
  }
  return 'list'
}

const viewMode = ref<DiskViewMode>(readViewMode())
const showFileToolbar = computed(
  () => !isShareRoot.value && !isMyShareRoot.value && disk.subEntries.length === 0,
)

function setViewMode(mode: DiskViewMode) {
  if (viewMode.value === mode) return
  viewMode.value = mode
  try {
    localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode)
  } catch {
    /* localStorage 不可用时仅内存生效 */
  }
}

/* ============ 排序 ============ */

const sortDisabled = computed(
  () =>
    !!disk.searchKeyword ||
    !disk.currentDirId ||
    isShareRoot.value ||
    isMyShareRoot.value ||
    disk.subEntries.length > 0,
)
const sortDisabledReason = computed(() => {
  if (disk.searchKeyword) return '搜索态不支持目录排序'
  if (!disk.currentDirId || isShareRoot.value || isMyShareRoot.value || disk.subEntries.length > 0) {
    return '请先进入一个目录后排序'
  }
  return ''
})

async function applySort(key: PanDirSortKey, dir: PanDirSortDir) {
  if (sortDisabled.value) return
  disk.setSort(key, dir)
  selectedIds.value = []
  await disk.refresh()
}

function onSortKeyChange(event: Event) {
  const key = (event.target as HTMLSelectElement).value as PanDirSortKey
  void applySort(key, disk.sortDir)
}

function onSortDirChange(event: Event) {
  const dir = (event.target as HTMLSelectElement).value as PanDirSortDir
  void applySort(disk.sortKey, dir)
}

/* ============ 高级搜索筛选 ============ */

const filterPanelOpen = ref(false)
const filterExt = ref('')
const filterStartDate = ref('')
const filterEndDate = ref('')
const filterMinSize = ref('')
const filterMaxSize = ref('')
const filterCreateUsers = ref('')
const filterUpdateUsers = ref('')

function resetFilterForm() {
  filterExt.value = ''
  filterStartDate.value = ''
  filterEndDate.value = ''
  filterMinSize.value = ''
  filterMaxSize.value = ''
  filterCreateUsers.value = ''
  filterUpdateUsers.value = ''
}

function parseFilterList(raw: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of String(raw || '').split(/[,，]+/)) {
    const value = part.trim()
    if (!value) continue
    const key = value.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(value)
  }
  return out
}

function validateFilterForm(): string {
  const start = filterStartDate.value.trim()
  const end = filterEndDate.value.trim()
  if (start && end && start > end) return '开始日期不能晚于结束日期'
  const minRaw = filterMinSize.value.trim()
  const maxRaw = filterMaxSize.value.trim()
  if (minRaw) {
    const n = Number(minRaw)
    if (!Number.isFinite(n) || n < 0) return '最小大小需为非负数字（MB）'
  }
  if (maxRaw) {
    const n = Number(maxRaw)
    if (!Number.isFinite(n) || n < 0) return '最大大小需为非负数字（MB）'
  }
  if (minRaw && maxRaw && Number(minRaw) > Number(maxRaw)) {
    return '最小大小不能大于最大大小'
  }
  return ''
}

function buildSearchFilters(): PanSearchFilters {
  const filters: PanSearchFilters = {}
  const ext = parseFilterList(filterExt.value).map((item) =>
    item.replace(/^\./, '').toLowerCase(),
  )
  if (ext.length) filters.extension = ext
  const start = filterStartDate.value.trim()
  if (start) filters.startDate = start
  const end = filterEndDate.value.trim()
  if (end) filters.endDate = end
  // 按 disk-pan.ts 注释：大小单位为 MB，greaterThan 为下限、lessThan 为上限
  const min = filterMinSize.value.trim()
  if (min) filters.greaterThan = min
  const max = filterMaxSize.value.trim()
  if (max) filters.lessThan = max
  const creators = parseFilterList(filterCreateUsers.value)
  if (creators.length) filters.createUsers = creators
  const updaters = parseFilterList(filterUpdateUsers.value)
  if (updaters.length) filters.updateUsers = updaters
  return filters
}

const activeFilterCount = computed(() => {
  const f = disk.searchFilters || {}
  let count = 0
  const ext = f.extension
  if (Array.isArray(ext) ? ext.length > 0 : !!ext) count += 1
  if (f.startDate !== undefined && f.startDate !== null && f.startDate !== '') count += 1
  if (f.endDate !== undefined && f.endDate !== null && f.endDate !== '') count += 1
  if (f.greaterThan !== undefined && f.greaterThan !== null && f.greaterThan !== '') count += 1
  if (f.lessThan !== undefined && f.lessThan !== null && f.lessThan !== '') count += 1
  if (Array.isArray(f.createUsers) && f.createUsers.length > 0) count += 1
  if (Array.isArray(f.updateUsers) && f.updateUsers.length > 0) count += 1
  return count
})

function applyFilterFormToStore(): boolean {
  const err = validateFilterForm()
  if (err) {
    disk.error = err
    return false
  }
  disk.error = ''
  disk.setSearchFilters(buildSearchFilters())
  return true
}

async function onApplyFilters() {
  if (!applyFilterFormToStore()) return
  if (disk.searchKeyword) {
    selectedIds.value = []
    await disk.search(disk.searchKeyword)
  } else {
    notice.value = '筛选条件已设置，输入关键词搜索时生效'
  }
}

async function onClearFilters() {
  resetFilterForm()
  disk.resetSearchFilters()
  disk.error = ''
  if (disk.searchKeyword) {
    selectedIds.value = []
    await disk.search(disk.searchKeyword)
  }
}

watch(
  () => disk.searchKeyword,
  (kw) => {
    if (!kw) resetFilterForm()
  },
)

/* ============ 多选与批量操作 ============ */

const selectedIds = ref<string[]>([])
const selectedSet = computed(() => new Set(selectedIds.value))
const selectedFiles = computed(() =>
  visibleFiles.value.filter((f) => selectedSet.value.has(f.id)),
)
const allVisibleSelected = computed(
  () =>
    visibleFiles.value.length > 0 &&
    visibleFiles.value.every((f) => selectedSet.value.has(f.id)),
)
const someVisibleSelected = computed(() =>
  visibleFiles.value.some((f) => selectedSet.value.has(f.id)),
)

function toggleSelect(f: DiskFile) {
  if (!f.id) return
  const next = new Set(selectedIds.value)
  if (next.has(f.id)) next.delete(f.id)
  else next.add(f.id)
  selectedIds.value = [...next]
}

function toggleSelectAllVisible(event: Event) {
  const checked = (event.target as HTMLInputElement).checked
  if (checked) {
    const next = new Set(selectedIds.value)
    for (const f of visibleFiles.value) {
      if (f.id) next.add(f.id)
    }
    selectedIds.value = [...next]
  } else {
    const visibleIds = new Set(visibleFiles.value.map((f) => f.id))
    selectedIds.value = selectedIds.value.filter((id) => !visibleIds.has(id))
  }
}

function clearSelection() {
  selectedIds.value = []
}

// 导航/切换盘/切换共享/搜索切换时清空选择；列表刷新时裁剪已失效的 id
watch(
  () => [disk.currentDrive?.id || '', disk.currentShareId, disk.currentDirId, disk.searchKeyword] as const,
  () => {
    selectedIds.value = []
  },
)
watch(
  () => disk.files,
  (files) => {
    if (!selectedIds.value.length) return
    const valid = new Set(files.map((f) => f.id))
    const next = selectedIds.value.filter((id) => valid.has(id))
    if (next.length !== selectedIds.value.length) selectedIds.value = next
  },
)

const isFilesContext = computed(
  () => !isShareRoot.value && !isMyShareRoot.value && disk.subEntries.length === 0,
)
const inSharedDir = computed(() => !!disk.currentShareId)
const isNormalFilesContext = computed(
  () => isFilesContext.value && !inSharedDir.value && !disk.searchKeyword,
)
const showBatchBar = computed(
  () => isFilesContext.value && selectedFiles.value.length > 0,
)
const showBatchCollect = computed(
  () => isFilesContext.value && !inSharedDir.value,
)
const batchBusy = computed(() => batchCollecting.value || batchDeleting.value)
const batchDownloadDisabled = computed(
  () => selectedFiles.value.some((f) => f.permissions?.downloadable === false),
)
const batchCollectDisabled = computed(
  () => selectedFiles.value.some((f) => f.permissions?.collectable === false),
)
const batchDeleteDisabled = computed(
  () => selectedFiles.value.some((f) => f.permissions?.deleteable === false),
)
const batchMoveCopyDisabled = computed(
  () => selectedFiles.value.some((f) => f.permissions?.editable === false),
)
const batchShareDisabled = computed(
  () => selectedFiles.value.some((f) => f.permissions?.shareable === false),
)

async function onBatchDownload() {
  const items = selectedFiles.value
  if (!items.length || batchDownloadDisabled.value) return
  disk.error = ''
  notice.value = ''
  try {
    const ids = items.map((f) => zipResourceId(f.id, f.type))
    const options = disk.currentShareId ? { shareId: disk.currentShareId } : {}
    const url = await downloadZipUrl(ids, options)
    await openUrl(url)
    notice.value = `已开始打包下载 ${items.length} 项`
  } catch (e: any) {
    disk.error = `打包下载失败：${e?.message || String(e)}。可尝试逐个下载或目录下载。`
  }
}

const batchCollecting = ref(false)

async function onBatchCollect() {
  const items = [...selectedFiles.value]
  if (!items.length || batchCollectDisabled.value || batchCollecting.value) return
  batchCollecting.value = true
  disk.error = ''
  notice.value = ''
  let ok = 0
  const failures: string[] = []
  for (const f of items) {
    try {
      await addCollect({ resourceId: f.id, resourceType: f.type })
      ok += 1
    } catch (e: any) {
      failures.push(`${f.name}：${e?.message || String(e)}`)
    }
  }
  batchCollecting.value = false
  selectedIds.value = []
  if (failures.length) {
    disk.error = `批量收藏完成：成功 ${ok} 项，失败 ${failures.length} 项（${failures[0]}）`
  } else {
    notice.value = `已收藏 ${ok} 项`
  }
  await disk.refresh()
}

const pendingBatchDelete = ref<DiskFile[] | null>(null)
const batchDeleting = ref(false)
const batchDeleteError = ref('')

function askBatchDelete() {
  if (!isNormalFilesContext.value || batchDeleteDisabled.value) return
  batchDeleteError.value = ''
  pendingBatchDelete.value = [...selectedFiles.value]
}

function closeBatchDelete() {
  if (batchDeleting.value) return
  pendingBatchDelete.value = null
  batchDeleteError.value = ''
}

async function confirmBatchDelete() {
  const items = pendingBatchDelete.value
  if (!items || !items.length || batchDeleting.value) return
  batchDeleting.value = true
  batchDeleteError.value = ''
  try {
    await disk.removeMany(items)
    pendingBatchDelete.value = null
    selectedIds.value = []
    notice.value = `已删除 ${items.length} 项`
  } catch (e: any) {
    batchDeleteError.value = e?.message || String(e)
  } finally {
    batchDeleting.value = false
  }
}

function onBatchMoveCopy(mode: 'move' | 'copy') {
  if (!isNormalFilesContext.value || batchMoveCopyDisabled.value) return
  if (!selectedFiles.value.length) return
  moveCopyMode.value = mode
  moveCopyFiles.value = [...selectedFiles.value]
  moveCopyOpen.value = true
}

const batchShareOpen = ref(false)
const batchShareItems = ref<DiskFile[]>([])

function onBatchShare() {
  if (!isNormalFilesContext.value || batchShareDisabled.value) return
  if (!selectedFiles.value.length) return
  batchShareItems.value = [...selectedFiles.value]
  batchShareOpen.value = true
}

async function onBatchShareSaved(results: unknown[]) {
  notice.value = `已为 ${results.length} 项创建共享`
  selectedIds.value = []
  await disk.refresh()
}

/* ============ 目录加载更多 ============ */

const showDirLoadMore = computed(
  () =>
    !disk.searchKeyword &&
    !isShareRoot.value &&
    !isMyShareRoot.value &&
    disk.hasMore,
)

async function onLoadMore() {
  if (disk.loadingMore || !disk.hasMore) return
  await disk.loadMore()
}

/* ============ 导航历史（后退 / 前进 / 上一级） ============ */

const backStack = ref<DiskNavSnapshot[]>([])
const forwardStack = ref<DiskNavSnapshot[]>([])
const canGoBack = computed(() => !!disk.searchKeyword || backStack.value.length > 0)
const canGoForward = computed(
  () => !disk.searchKeyword && forwardStack.value.length > 0,
)
const canGoUp = computed(() => !disk.searchKeyword && disk.trail.length > 1)

function snapshotKey(s: DiskNavSnapshot): string {
  return [
    s.drive.id,
    s.drive.kind,
    s.shareId,
    s.trail.map((t) => `${t.id}:${t.name}`).join('/'),
  ].join('|')
}

function currentSnapshot(): DiskNavSnapshot | null {
  const drive = disk.currentDrive
  if (!drive) return null
  return {
    drive: { ...drive },
    trail: disk.trail.map((t) => ({ ...t })),
    shareId: disk.currentShareId,
  }
}

function recordHistory() {
  const snap = currentSnapshot()
  if (!snap) return
  const top = backStack.value[backStack.value.length - 1]
  if (!top || snapshotKey(top) !== snapshotKey(snap)) {
    backStack.value.push(snap)
    if (backStack.value.length > 100) backStack.value.shift()
  }
  forwardStack.value = []
}

async function goBack() {
  if (disk.searchKeyword) {
    await onExitSearch()
    return
  }
  if (!backStack.value.length) return
  const target = backStack.value.pop()!
  const current = currentSnapshot()
  if (current) forwardStack.value.push(current)
  keyword.value = ''
  selectedIds.value = []
  await disk.restoreNav(target)
}

async function goForward() {
  if (disk.searchKeyword || !forwardStack.value.length) return
  const target = forwardStack.value.pop()!
  const current = currentSnapshot()
  if (current) backStack.value.push(current)
  keyword.value = ''
  selectedIds.value = []
  await disk.restoreNav(target)
}

async function goUp() {
  if (!canGoUp.value) return
  recordHistory()
  keyword.value = ''
  selectedIds.value = []
  await disk.jumpTo(disk.trail.length - 2)
}

/* ============ 新功能入口与弹窗状态 ============ */

const recentOpen = ref(false)
const collectOpen = ref(false)
const quotaOpen = ref(false)
const blankDocOpen = ref(false)
const permissionOpen = ref(false)
const propsOpen = ref(false)
const transferOpen = ref(false)
const shareItemsOpen = ref(false)
const sharePageOpen = ref(false)

const permissionItem = ref<{ id: string; name: string; type: 'D' | 'F' } | null>(null)
const propsItem = ref<{ id: string; name: string; type: 'D' | 'F' } | null>(null)
const transferShare = ref<PanShareItem | null>(null)
const shareItemsShare = ref<PanShareItem | null>(null)
const sharePageShare = ref<PanShareItem | null>(null)

const currentDirName = computed(
  () =>
    disk.trail[disk.trail.length - 1]?.name ||
    disk.currentDrive?.name ||
    '',
)

const quotaPersonalRootId = computed(() => authService.getCurrentUserId())

const quotaRootId = computed(() => {
  const drive = disk.currentDrive
  if (!drive) return ''
  if (drive.kind === 'private') return authService.getCurrentUserId()
  if (drive.kind === 'team' || drive.kind === 'org') {
    const entered = disk.trail[1]?.id || ''
    if (entered) return entered
    if (disk.subEntries.length === 1) return disk.subEntries[0]?.id || ''
    return ''
  }
  if (drive.kind === 'public') {
    return String(drive.classId || disk.trail[0]?.id || '')
  }
  return ''
})

const quotaDirId = computed(() => disk.currentDirId || quotaRootId.value)

const quotaRootName = computed(() => {
  const drive = disk.currentDrive
  if (!drive) return ''
  if ((drive.kind === 'team' || drive.kind === 'org') && disk.trail[1]?.name) {
    return disk.trail[1].name
  }
  if (drive.kind === 'public' && disk.trail[1]?.name) return disk.trail[1].name
  return drive.name || ''
})

const quotaAvailable = computed(() => !!quotaRootId.value)

const quotaButtonTitle = computed(() => {
  const drive = disk.currentDrive
  if (!drive) return '请先选择一个云盘'
  if (drive.kind === 'shared' || drive.kind === 'myshare') {
    return '共享协作没有空间配额'
  }
  if (!quotaAvailable.value) {
    if (drive.kind === 'team' || drive.kind === 'org') {
      return '请先进入一个团队/部门后查看配额'
    }
    return '当前空间暂不支持查看配额'
  }
  return `查看「${quotaRootName.value || '当前空间'}」的空间配额`
})

const transferRoots = computed<Array<{ id: string; name: string }>>(() => {
  const out: Array<{ id: string; name: string }> = []
  const seen = new Set<string>()
  const push = (id: string | undefined, name: string | undefined) => {
    const rid = String(id || '').trim()
    if (!rid || seen.has(rid)) return
    seen.add(rid)
    out.push({ id: rid, name: String(name || rid) })
  }
  const uid = authService.getCurrentUserId()
  if (uid) push(uid, '个人盘')
  const drive = disk.currentDrive
  if (drive) {
    if ((drive.kind === 'team' || drive.kind === 'org') && disk.trail[1]?.id) {
      push(disk.trail[1].id, disk.trail[1].name)
    } else if (drive.kind === 'team' || drive.kind === 'org') {
      for (const entry of disk.subEntries) {
        if (entry.type === 'D') push(entry.id, entry.name)
      }
    } else if (drive.kind === 'public') {
      push(String(drive.classId || disk.trail[0]?.id || ''), drive.name)
    }
  }
  return out
})

const currentShareRef = computed<PanShareItem | null>(() => {
  if (!disk.currentShareId) return null
  const rootTrail = disk.trail[1]
  return {
    id: disk.currentShareId,
    title: rootTrail?.name || disk.currentPath || '分享',
    resourceId: rootTrail?.id || disk.currentDirId,
    resourceType: 'D',
    way: 2,
  }
})

/* ============ 工具函数：文件展示与操作 ============ */

interface FileAction {
  key: string
  label: string
  class?: string
  title?: string
}

function fileIcon(f: DiskFile): string {
  return f.type === 'D' ? '📁' : iconFor(f.ext)
}

function fileTypeLabel(f: DiskFile): string {
  return f.type === 'D' ? '目录' : (f.ext || '文件')
}

function fileSizeLabel(f: DiskFile): string {
  return f.size ? fmtSize(f.size) : '-'
}

function fileSnippet(f: DiskFile): string {
  return disk.searchKeyword && disk.searchType === 2 ? searchSnippet(f) : ''
}

function canCollectItem(f: DiskFile): boolean {
  return !!f.id && f.permissions?.collectable !== false
}

function canCopyShortcut(f: DiskFile): boolean {
  return !!f.id
}

function canManagePermission(f: DiskFile): boolean {
  if (!f.id) return false
  const kind = disk.currentDrive?.kind
  if (disk.currentShareId || kind === 'shared' || kind === 'myshare') {
    return f.permissions?.manageable === true
  }
  return f.permissions?.manageable !== false
}

function fileActions(f: DiskFile): FileAction[] {
  const actions: FileAction[] = []
  if (disk.searchKeyword) {
    if (f.type === 'D') actions.push({ key: 'openSearchDir', label: '打开', class: 'small' })
    actions.push({ key: 'locate', label: '定位', class: 'secondary small' })
  }
  if (canPreviewFile(f)) actions.push({ key: 'preview', label: '预览', class: 'small' })
  if (!disk.currentShareId && canOnlineEdit(f) && f.permissions?.onlineEditable !== false) {
    actions.push({ key: 'onlineEdit', label: '在线编辑', class: 'small' })
  }
  if (canEditItem(f)) {
    actions.push({ key: 'rename', label: '重命名', class: 'secondary small' })
    actions.push({ key: 'move', label: '移动', class: 'secondary small' })
    actions.push({ key: 'copy', label: '复制', class: 'secondary small' })
  }
  if (canSyncDir(f)) {
    const task = syncTaskFor(f)
    actions.push({
      key: 'sync',
      label: task ? '已同步' : '同步到本地',
      class: task ? 'secondary small synced-btn' : 'secondary small',
      title: task ? '该目录已有同步任务，点击管理同步' : '将该目录同步到本地',
    })
  }
  if (canShare(f)) actions.push({ key: 'share', label: '分享', class: 'secondary small' })
  if (f.type === 'F' && !disk.currentShareId) {
    actions.push({ key: 'versions', label: '历史版本', class: 'secondary small' })
  }
  if (f.type === 'F' && f.permissions?.downloadable !== false) {
    actions.push({ key: 'download', label: '下载', class: 'secondary small' })
  }
  if (f.type === 'D' && f.permissions?.downloadable !== false) {
    actions.push({ key: 'downloadDir', label: '下载', class: 'secondary small' })
  }
  if (canCollectItem(f)) actions.push({ key: 'collect', label: '收藏', class: 'secondary small' })
  if (canCopyShortcut(f)) {
    actions.push({ key: 'copyLink', label: '复制链接', class: 'secondary small', title: '复制快捷链接' })
  }
  if (canManagePermission(f)) {
    actions.push({ key: 'permission', label: '授权管理', class: 'secondary small' })
  }
  actions.push({ key: 'properties', label: '属性', class: 'secondary small' })
  if (!disk.currentShareId && f.permissions?.deleteable !== false) {
    actions.push({ key: 'delete', label: '删除', class: 'secondary small danger-btn' })
  }
  return actions
}

function onFileAction(key: string, f: DiskFile) {
  switch (key) {
    case 'openSearchDir': void onOpenSearchDir(f); break
    case 'locate': void onLocate(f); break
    case 'preview': void onPreview(f); break
    case 'onlineEdit': void onOnlineEdit(f); break
    case 'rename': onRename(f); break
    case 'move': onMoveCopy(f, 'move'); break
    case 'copy': onMoveCopy(f, 'copy'); break
    case 'sync': onSyncDir(f); break
    case 'share': onShare(f); break
    case 'versions': onVersions(f); break
    case 'download': void onDownload(f); break
    case 'downloadDir': void onDownloadDir(f); break
    case 'collect': void onCollect(f); break
    case 'copyLink': void onCopyShortcutLink(f); break
    case 'permission': onPermission(f); break
    case 'properties': onPropertiesForFile(f); break
    case 'delete': onDelete(f); break
  }
}

let deepLinkSeq = 0

/** 全局搜索跳转：/disk?file=<id>&type=<F|D>&name=&mode=open|reveal */
async function handleSearchDeepLink() {
  const id = String(route.query.file || '')
  const rawType = String(route.query.type || '')
  if (!id || (rawType !== 'F' && rawType !== 'D')) return
  const run = ++deepLinkSeq
  const name = String(route.query.name || '')
  const type: 'F' | 'D' = rawType === 'D' ? 'D' : 'F'
  const mode: 'open' | 'reveal' =
    String(route.query.mode) === 'open' ? 'open' : 'reveal'
  recordHistory()
  await disk.openSearchHit({ id, name, type, path: '' }, mode)
  if (run !== deepLinkSeq) return
  await router.replace({ path: '/disk' })
}

/** 全局搜索跳转：/disk?share=<id>&way=<1|2> 打开我的共享 / 共享给我。 */
async function handleShareDeepLink() {
  const shareId = String(route.query.share || '')
  if (!shareId) return
  const way = String(route.query.way || '1') === '2' ? 2 : 1
  const drive = disk.drives.find((item) => item.kind === (way === 2 ? 'shared' : 'myshare'))
  if (drive) {
    recordHistory()
    await disk.openDrive(drive)
  }
  if (way === 2) {
    const share = disk.shares.find((item) => item.id === shareId)
    if (share?.resourceType === 'D') {
      recordHistory()
      await disk.enterShare(share)
    } else if (share) keyword.value = share.title
  } else {
    const share = disk.myShares.find((item) => item.id === shareId)
    if (share) keyword.value = share.title
  }
  await router.replace({ path: '/disk' })
}

onMounted(async () => {
  if (!auth.isLoggedIn) {
    router.replace('/login')
    return
  }
  await disk.loadDrives()
  if (route.query.share) await handleShareDeepLink()
  else await handleSearchDeepLink()
})

watch(
  () => route.query.file,
  async (id) => {
    if (!id || !auth.isLoggedIn) return
    await handleSearchDeepLink()
  },
)

watch(
  () => route.query.share,
  async (id) => {
    if (!id || !auth.isLoggedIn) return
    await handleShareDeepLink()
  },
)

function driveIcon(kind: string): string {
  switch (kind) {
    case 'private': return '👤'
    case 'team': return '👥'
    case 'org': return '🏢'
    case 'public': return '📢'
    case 'shared': return '🤝'
    case 'myshare': return '🔗'
    default: return '📁'
  }
}

function subEntryLabel(): string {
  const kind = disk.currentDrive?.kind
  return kind === 'org' ? '部门' : '团队'
}

async function onOpenDrive(d: DiskDrive) {
  recordHistory()
  keyword.value = ''
  selectedIds.value = []
  await disk.openDrive(d)
}

async function onRefresh() {
  selectedIds.value = []
  await disk.refresh()
}

async function onJumpTo(index: number) {
  if (index < 0 || index >= disk.trail.length - 1) return
  recordHistory()
  keyword.value = ''
  selectedIds.value = []
  await disk.jumpTo(index)
}

async function onEnterTeam(team: DiskFile) {
  recordHistory()
  keyword.value = ''
  selectedIds.value = []
  await disk.enterTeam(team)
}

async function onDblClick(f: DiskFile) {
  if (f.type !== 'D') return
  if (disk.searchKeyword) {
    await onOpenSearchDir(f)
  } else {
    recordHistory()
    selectedIds.value = []
    await disk.enter(f)
  }
}

async function onOpenShare(s: PanShareItem) {
  if (s.resourceType === 'D') {
    recordHistory()
    keyword.value = ''
    selectedIds.value = []
    await disk.enterShare(s)
  } else if (s.permissions?.downloadable !== false) {
    await disk.downloadShare(s)
  }
}

async function onDownloadShare(s: PanShareItem) {
  await disk.downloadShare(s)
}

async function onDownloadShareDir(s: PanShareItem) {
  await disk.downloadShareDir(s)
}

async function onPreviewShare(s: PanShareItem) {
  await disk.previewShare(s)
}

/* ============ 共享 ============ */

const versionOpen = ref(false)
const versionItem = ref<DiskFile | null>(null)

function onVersions(f: DiskFile) {
  versionItem.value = f
  versionOpen.value = true
}

/** 还原成功后当前目录里的文件已变，刷新列表与文件信息 */
async function onVersionRestored() {
  await disk.refresh()
}

const shareOpen = ref(false)
const shareItem = ref<{ id: string; name: string; type: 'D' | 'F' } | null>(null)
const shareEdit = ref<PanShareItem | null>(null)

/** 自己的盘里的文件/目录才能发起共享 */
function canShare(f: DiskFile): boolean {
  const kind = disk.currentDrive?.kind
  return (
    !!f.id &&
    !disk.currentShareId &&
    kind !== 'shared' &&
    kind !== 'myshare' &&
    f.permissions?.shareable !== false
  )
}

function onShare(f: DiskFile) {
  shareItem.value = { id: f.id, name: f.name, type: f.type }
  shareEdit.value = null
  shareOpen.value = true
}

function onEditShare(s: PanShareItem) {
  shareItem.value = {
    id: s.resourceId || s.id,
    name: s.title,
    type: s.resourceType,
  }
  shareEdit.value = s
  shareOpen.value = true
}

function onShareSaved(edited: boolean) {
  // 新建成功由弹窗展示链接；编辑保存后弹窗直接关闭，这里给个提示
  if (edited) notice.value = '共享已更新'
}

function shareTypeLabel(s: PanShareItem): string {
  return s.shareType === 'S' ? '内部共享' : '外链共享'
}

function isShareValid(s: PanShareItem): boolean {
  return s.status === 0 || s.status === -2
}

function shareStatusText(s: PanShareItem): string {
  if (s.status === 1) return '已过期'
  if (s.status === -1) return '已失效'
  return '有效'
}

function shareExpireText(s: PanShareItem): string {
  if (s.expiredInfo) return s.expiredInfo
  if (s.status === 0) return '永久有效'
  return fmtExpire(s.expireDate)
}

function shareIcon(s: PanShareItem): string {
  return s.resourceType === 'D' ? '📁' : '📄'
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* 退回隐藏 textarea + execCommand */
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.left = '-9999px'
    ta.style.top = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

async function onCopyShareLink(s: PanShareItem) {
  disk.error = ''
  notice.value = ''
  try {
    let href = s.href
    let password = s.password
    if (!href) {
      const info = await shareInfo(s.id)
      href = info.href
      password = info.password
    }
    if (!href) throw new Error('服务端未返回链接地址')
    const text = password ? `${href} 提取码：${password}` : href
    const ok = await copyTextToClipboard(text)
    if (!ok) throw new Error('复制到剪贴板失败')
    notice.value = password ? '链接及提取码已复制' : '链接已复制'
  } catch (e: any) {
    disk.error = '复制链接失败：' + (e?.message || String(e))
  }
}

async function onCopyShortcutLink(f: DiskFile) {
  disk.error = ''
  notice.value = ''
  try {
    const url = await shortcutLink(shortcutResourceId(f.id, f.type))
    const ok = await copyTextToClipboard(url)
    if (!ok) throw new Error('复制到剪贴板失败')
    notice.value = `已复制「${f.name}」的快捷链接`
  } catch (e: any) {
    disk.error = '复制链接失败：' + (e?.message || String(e))
  }
}

async function onCollect(f: DiskFile) {
  if (!f.id) return
  disk.error = ''
  notice.value = ''
  try {
    await addCollect({
      resourceId: f.id,
      resourceType: f.type,
      ...(disk.currentShareId ? { shareId: disk.currentShareId } : {}),
    })
    notice.value = `已收藏「${f.name}」`
  } catch (e: any) {
    disk.error = '收藏失败：' + (e?.message || String(e))
  }
}

async function onCollectShare(s: PanShareItem) {
  disk.error = ''
  notice.value = ''
  try {
    await addCollect({
      resourceId: s.resourceId || s.id,
      resourceType: s.resourceType,
      shareId: s.id,
      shareType: s.shareType,
    })
    notice.value = `已收藏「${s.title}」`
  } catch (e: any) {
    disk.error = '收藏失败：' + (e?.message || String(e))
  }
}

function onPermission(f: DiskFile) {
  permissionItem.value = { id: f.id, name: f.name, type: f.type }
  permissionOpen.value = true
}

async function onPermissionChanged(payload: {
  action: 'grant' | 'revoke'
  resourceId: string
  resourceType: 'D' | 'F'
}) {
  notice.value = payload.action === 'grant' ? '已更新授权' : '已撤销授权'
  await disk.refresh()
}

function onProperties(item: { id: string; name: string; type: 'D' | 'F' }) {
  propsItem.value = { id: item.id, name: item.name, type: item.type }
  propsOpen.value = true
}

function onPropertiesForFile(f: DiskFile) {
  onProperties({ id: f.id, name: f.name, type: f.type })
}

function onViewShareItems(s: PanShareItem) {
  shareItemsShare.value = s
  shareItemsOpen.value = true
}

async function onShareItemsChanged(payload: {
  shareId: string
  action: 'refresh' | 'copy-link' | 'open-page'
}) {
  if (payload.action === 'refresh') await disk.refresh()
}

function onOpenSharePage(s: PanShareItem) {
  sharePageShare.value = s
  sharePageOpen.value = true
}

async function onSharePageSaved(payload: { targetName: string }) {
  notice.value = `已保存到「${payload.targetName}」`
  await disk.refresh()
}

function askTransfer(s: PanShareItem | null) {
  if (!s) return
  transferShare.value = s
  transferOpen.value = true
}

async function onTransferDone(payload: {
  shareId: string
  targetId: string
  targetName: string
  targetPath: string
  count: number
  whole: boolean
}) {
  notice.value = `已转存 ${payload.count} 项到「${payload.targetName}」`
  await disk.refresh()
}

function recentToDiskFile(item: RecentUseItem): DiskFile {
  return {
    id: item.id,
    name: item.name,
    path: item.path || '',
    type: item.type,
    ext: item.extension || extOf(item.name),
    size: item.size,
    updateTime: typeof item.updatedAt === 'number' ? item.updatedAt : undefined,
  }
}

function collectToDiskFile(item: CollectResourceItem): DiskFile {
  const type: 'D' | 'F' = item.type === 'D' ? 'D' : 'F'
  return {
    id: item.id,
    name: item.name,
    path: item.path || '',
    type,
    ext: item.extension || extOf(item.name),
    size: item.size,
    updateTime: typeof item.updatedAt === 'number' ? item.updatedAt : undefined,
  }
}

async function onOpenRecentItem(item: RecentUseItem) {
  recentOpen.value = false
  if (item.deleted || !item.id) return
  const file = recentToDiskFile(item)
  if (item.type === 'D') {
    recordHistory()
    keyword.value = ''
    selectedIds.value = []
    await disk.openSearchHit(file, 'open')
    return
  }
  if (canOnlineEdit(file)) {
    await disk.onlineEdit(file)
    return
  }
  if (canPreviewFile(file)) {
    await disk.preview(file)
    return
  }
  recordHistory()
  keyword.value = ''
  selectedIds.value = []
  await disk.openSearchHit(file, 'reveal')
}

async function onLocateRecentItem(item: RecentUseItem) {
  recentOpen.value = false
  if (item.deleted || !item.id) return
  recordHistory()
  keyword.value = ''
  selectedIds.value = []
  await disk.openSearchHit(recentToDiskFile(item), 'reveal')
}

function onRecentDeleted() {
  /* 最近使用列表由弹窗自行维护 */
}

function onRecentCleared() {
  /* 最近使用列表由弹窗自行维护 */
}

async function onOpenCollectItem(item: CollectResourceItem) {
  collectOpen.value = false
  if (item.deleted) return
  const type = String(item.type || '').toUpperCase()
  if (type === 'S' || type === 'P' || type === 'K') {
    notice.value = '该收藏为分享内容，请从「共享给我」打开'
    return
  }
  const file = collectToDiskFile(item)
  if (file.type === 'D') {
    recordHistory()
    keyword.value = ''
    selectedIds.value = []
    await disk.openSearchHit(file, 'open')
    return
  }
  if (canOnlineEdit(file)) {
    await disk.onlineEdit(file)
    return
  }
  if (canPreviewFile(file)) {
    await disk.preview(file)
    return
  }
  recordHistory()
  keyword.value = ''
  selectedIds.value = []
  await disk.openSearchHit(file, 'reveal')
}

async function onLocateCollectItem(item: CollectResourceItem) {
  collectOpen.value = false
  if (item.deleted) return
  const type = String(item.type || '').toUpperCase()
  if (type === 'S' || type === 'P' || type === 'K') {
    notice.value = '该收藏为分享内容，无法定位到目录'
    return
  }
  recordHistory()
  keyword.value = ''
  selectedIds.value = []
  await disk.openSearchHit(collectToDiskFile(item), 'reveal')
}

function onCollectRemoved() {
  /* 收藏列表由弹窗自行维护 */
}

function onCollectGroupsChanged() {
  /* 收藏分组由弹窗自行维护 */
}

function onQuotaCalibrated(payload: { rootId: string }) {
  notice.value = `已校准配额（${payload.rootId}）`
}

function onQuotaApplied(payload: {
  dirId: string
  applyValue: number
  override: boolean
}) {
  notice.value = `已提交扩容申请（${payload.applyValue} GB）`
}

async function onBlankCreated(payload: {
  kind: BlankDocKind
  name: string
  file: BlankFileResult
}) {
  notice.value = payload.file?.id
    ? `已创建「${payload.name}」，可在列表中点击「在线编辑」打开`
    : `已创建「${payload.name}」`
  await disk.refresh()
}

async function onClearInvalid() {
  try {
    await disk.clearInvalid(1)
    notice.value = '已清理失效共享'
  } catch (e: any) {
    disk.error = '清理失败：' + (e?.message || String(e))
  }
}

const pendingRevoke = ref<PanShareItem | null>(null)
const revoking = ref(false)
const revokeError = ref('')

function askRevoke(s: PanShareItem) {
  revokeError.value = ''
  pendingRevoke.value = s
}

function closeRevoke() {
  if (revoking.value) return
  pendingRevoke.value = null
  revokeError.value = ''
}

async function confirmRevoke() {
  const s = pendingRevoke.value
  if (!s || revoking.value) return
  const way = s.way || 1
  revoking.value = true
  revokeError.value = ''
  try {
    await disk.revokeShare(s)
    pendingRevoke.value = null
    notice.value = way === 1 ? '已取消共享' : '已删除共享'
  } catch (e: any) {
    revokeError.value = e?.message || String(e)
  } finally {
    revoking.value = false
  }
}

async function onPreview(f: DiskFile) {
  await disk.preview(f)
}

/** 共享列表中的单文件分享：按文件名扩展名 + 预览权限判断 */
function canPreviewShare(s: PanShareItem): boolean {
  return canPreviewName(s.title) && s.permissions?.previewable !== false
}

async function onGlobalSearch() {
  const kw = keyword.value.trim()
  if (!kw) return
  if (disk.searchScope === 'current' && !disk.currentDirId) {
    disk.searchScope = 'all'
  }
  if (!applyFilterFormToStore()) return
  keyword.value = ''
  selectedIds.value = []
  await disk.search(kw)
}

/** 搜索类型/范围改变后，若正在看搜索结果就立即重搜 */
async function onSearchOptionChange() {
  if (!disk.searchKeyword) return
  selectedIds.value = []
  await disk.search(disk.searchKeyword)
}

async function onExitSearch() {
  keyword.value = ''
  resetFilterForm()
  selectedIds.value = []
  await disk.exitSearch()
}

async function onOpenSearchDir(f: DiskFile) {
  keyword.value = ''
  selectedIds.value = []
  recordHistory()
  await disk.openSearchHit(f, 'open')
}

async function onLocate(f: DiskFile) {
  keyword.value = ''
  selectedIds.value = []
  recordHistory()
  await disk.openSearchHit(f, 'reveal')
}

async function onMkdir() {
  if (!mkdirName.value.trim()) return
  try {
    await disk.mkdir(mkdirName.value.trim())
    mkdirName.value = ''
    showMkdir.value = false
  } catch (e: any) {
    disk.error = '新建目录失败：' + (e?.message || String(e))
  }
}

function pickUpload() {
  uploadInput.value?.click()
}

async function pickUploadDirectory() {
  if (!canWrite.value || pickingDirectory.value) return
  pickingDirectory.value = true
  disk.error = ''
  notice.value = ''
  try {
    const selected = await open({ directory: true, multiple: true })
    const paths = Array.isArray(selected) ? selected : selected ? [selected] : []
    if (!paths.length) return
    await enqueueLocalPaths(paths, '所选目录为空，没有可上传的文件')
  } catch (e: any) {
    disk.error = '选择或扫描目录失败：' + (e?.message || String(e))
  } finally {
    pickingDirectory.value = false
  }
}

/** Tauri 原生拖放与目录选择共用：普通文件路径不带子目录，目录路径保留根目录层级。 */
async function enqueueLocalPaths(paths: string[], emptyMessage: string) {
  const dirId = disk.currentDirId
  if (!dirId || !canWrite.value) throw new Error('当前目录不可上传')
  const dirLabel = `${disk.currentDrive?.name || '云盘'} · ${disk.currentPath}`
  const files = await scanLocalUploadPaths(paths)
  if (!files.length) {
    notice.value = emptyMessage
    return
  }
  uploads.enqueueLocal(files, dirId, dirLabel, () => {
    disk.refresh()
  })
  disk.error = ''
  notice.value = `已加入 ${files.length} 个文件，将保留目录结构上传`
}

function enqueueFiles(files: File[]) {
  if (!files.length) return
  if (disk.searchKeyword) {
    disk.error = '请先退出搜索再上传'
    return
  }
  const dirId = disk.currentDirId
  if (!dirId) {
    disk.error = '请先进入一个目录'
    return
  }
  disk.error = ''
  uploads.enqueue(files, dirId, `${disk.currentDrive?.name || '云盘'} · ${disk.currentPath}`, () => {
    disk.refresh()
  })
}

function onUploadChange(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files || [])
  input.value = ''
  enqueueFiles(files)
}

interface DroppedFile {
  file: File
  relativePath: string
}

function readDirectoryEntries(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => {
    const all: FileSystemEntry[] = []
    const next = () => {
      reader.readEntries((batch) => {
        if (!batch.length) {
          resolve(all)
          return
        }
        all.push(...batch)
        next()
      }, reject)
    }
    next()
  })
}

function entryToFile(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => entry.file(resolve, reject))
}

async function collectDroppedEntry(entry: FileSystemEntry, prefix: string, out: DroppedFile[]) {
  if (entry.isFile) {
    const file = await entryToFile(entry as FileSystemFileEntry)
    out.push({ file, relativePath: prefix + entry.name })
    return
  }
  if (!entry.isDirectory) return
  const dir = entry as FileSystemDirectoryEntry
  const dirPrefix = `${prefix}${entry.name}/`
  const children = await readDirectoryEntries(dir.createReader())
  for (const child of children) {
    await collectDroppedEntry(child, dirPrefix, out)
  }
}

function onDragLeave(event: DragEvent) {
  const target = event.currentTarget as HTMLElement | null
  const related = event.relatedTarget as Node | null
  if (!target || !related || !target.contains(related)) dragging.value = false
}

function onDrop(event: DragEvent) {
  dragging.value = false
  const transfer = event.dataTransfer
  // webkitGetAsEntry 只能在 drop 事件同步阶段读取，必须先把条目抓出来再异步遍历。
  const entries: FileSystemEntry[] = []
  for (const item of Array.from(transfer?.items || [])) {
    if (item.kind !== 'file') continue
    const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null
    if (entry) entries.push(entry)
  }
  const fallbackFiles = Array.from(transfer?.files || [])
  void (async () => {
    try {
      let items: DroppedFile[] = []
      if (entries.some((entry) => entry.isDirectory)) {
        for (const entry of entries) await collectDroppedEntry(entry, '', items)
      } else {
        items = fallbackFiles.map((file) => ({ file, relativePath: file.name }))
      }
      if (!items.length) {
        if (entries.some((entry) => entry.isDirectory)) {
          notice.value = '拖入的目录为空，没有可上传的文件'
        }
        return
      }
      if (!canWrite.value) {
        disk.error = '当前目录不可上传'
        return
      }
      if (disk.searchKeyword) {
        disk.error = '请先退出搜索再上传'
        return
      }
      const dirId = disk.currentDirId
      if (!dirId) {
        disk.error = '请先进入一个目录'
        return
      }
      disk.error = ''
      uploads.enqueueWithPaths(
        items,
        dirId,
        `${disk.currentDrive?.name || '云盘'} · ${disk.currentPath}`,
        () => {
          disk.refresh()
        },
      )
      if (items.some((item) => item.relativePath.includes('/'))) {
        notice.value = `已加入 ${items.length} 个文件，将保留目录结构上传`
      }
    } catch (e: any) {
      disk.error = '拖拽上传失败：' + (e?.message || String(e))
    }
  })()
}

const pendingDelete = ref<DiskFile | null>(null)
const deleting = ref(false)
const deleteError = ref('')
const confirmButton = ref<HTMLButtonElement | null>(null)

function onDelete(f: DiskFile) {
  deleteError.value = ''
  pendingDelete.value = f
  nextTick(() => confirmButton.value?.focus())
}

function closeDelete() {
  if (deleting.value) return
  pendingDelete.value = null
  deleteError.value = ''
}

async function confirmDelete() {
  const f = pendingDelete.value
  if (!f || deleting.value) return
  deleting.value = true
  deleteError.value = ''
  try {
    await disk.remove(f)
    pendingDelete.value = null
  } catch (e: any) {
    deleteError.value = e?.message || String(e)
  } finally {
    deleting.value = false
  }
}

async function onDownload(f: DiskFile) {
  await disk.download(f)
}

async function onDownloadDir(f: DiskFile) {
  await disk.downloadDir(f)
}

async function onOnlineEdit(f: DiskFile) {
  await disk.onlineEdit(f)
}

function canOnlineEdit(f: DiskFile): boolean {
  return f.type === 'F' && !!f.ext && OFFICE_EXT.has(f.ext.toLowerCase())
}

function extOf(name: string): string | undefined {
  return name.includes('.') ? name.split('.').pop()!.toLowerCase() : undefined
}

function iconFor(ext?: string): string {
  if (!ext) return '📄'
  const e = ext.toLowerCase()
  if (['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp'].includes(e)) return '🖼️'
  if (['doc', 'docx'].includes(e)) return '📝'
  if (['xls', 'xlsx'].includes(e)) return '📊'
  if (['ppt', 'pptx'].includes(e)) return '📽️'
  if (['mp4', 'mov', 'avi', 'mkv'].includes(e)) return '🎬'
  if (['mp3', 'wav', 'm4a'].includes(e)) return '🎵'
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(e)) return '📦'
  if (['pdf'].includes(e)) return '📕'
  if (['txt', 'md', 'log', 'json', 'xml'].includes(e)) return '📃'
  return '📄'
}

function fmtSize(n: number): string {
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB'
  return (n / 1024 / 1024 / 1024).toFixed(1) + ' GB'
}

function fmtTime(t?: number): string {
  if (!t) return '-'
  return new Date(t).toLocaleString('zh-CN', { hour12: false })
}

function fmtExpire(t?: number | string | null): string {
  if (!t) return '永久'
  return new Date(t).toLocaleDateString('zh-CN')
}
</script>

<style scoped>
.disk-layout { display: grid; grid-template-columns: 56px 200px 1fr; height: 100%; }

.drive-panel {
  background: var(--panel); border-right: 1px solid var(--border);
  display: flex; flex-direction: column; overflow: hidden;
}
.panel-header { height: var(--titlebar-height); padding: 0 16px 0 26px; display: flex; align-items: center; border-bottom: 1px solid var(--border); }
.panel-header h3 { font-size: 15px; font-weight: 600; }
.drive-list { list-style: none; flex: 1; overflow-y: auto; }
.drive-list li {
  padding: 12px 16px; display: flex; align-items: center; gap: 10px;
  cursor: pointer; font-size: 14px;
}
.drive-list li:hover { background: var(--hover); }
.drive-list li.active { background: var(--selected); color: var(--primary); font-weight: 500; }
.drive-list li.empty { color: var(--text-muted); cursor: default; justify-content: center; }
.drive-icon { font-size: 16px; }

.disk-main { position: relative; display: flex; flex-direction: column; overflow: hidden; background: var(--bg); }
.disk-header {
  padding: 0 16px 10px; background: var(--panel);
  border-bottom: 1px solid var(--border);
  display: flex; flex-direction: column; gap: 8px;
}
/* 导航区：可点击路径面包屑包成一个簇，根段就是回到盘根 */
.nav-bar { display: flex; align-items: center; gap: 12px; min-height: var(--titlebar-height); }
.nav-group {
  flex: 1; min-width: 0;
  display: flex; align-items: center; gap: 4px;
  padding: 3px 6px;
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  border-radius: 8px;
}
.crumbs {
  flex: 1; min-width: 0;
  display: flex; align-items: center; gap: 2px;
  overflow-x: auto; overflow-y: hidden; white-space: nowrap;
  padding: 2px 2px 2px 4px;
  scrollbar-width: none;
}
.crumbs::-webkit-scrollbar { display: none; }
.crumb {
  flex: 0 0 auto; max-width: 200px;
  display: flex; align-items: center; gap: 5px;
  padding: 3px 7px; border-radius: 5px;
  background: transparent; color: var(--text-muted); font-size: 13px;
  overflow: hidden; white-space: nowrap;
}
.crumb-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.crumb:not(.current):hover { background: var(--hover); color: var(--text); }
.crumb.current { color: var(--text); font-weight: 500; }
/* 根段带上盘图标，平铺看起来仍像「回到盘根」入口 */
.crumb.root { color: var(--text); }
.crumb-root-icon { flex: 0 0 auto; font-size: 13px; opacity: 0.85; }
.crumb-sep { flex: 0 0 auto; color: var(--text-muted); opacity: 0.6; font-size: 12px; }

/* 操作区：与导航簇之间用竖线隔开，上传是主操作 */
.action-group {
  flex: 0 0 auto;
  display: flex; align-items: center; flex-wrap: wrap; justify-content: flex-end; gap: 6px 8px;
  padding-left: 12px;
  border-left: 1px solid var(--border);
}
.action-btn { padding: 5px 12px; font-size: 12px; background: var(--surface-2); color: var(--text); white-space: nowrap; }
.action-btn:hover:not(:disabled) { background: var(--hover); }
.action-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.action-btn.primary-action { background: var(--primary); color: #fff; }
.action-btn.primary-action:hover:not(:disabled) { background: var(--primary-hover); }
.action-btn.sync-active-btn { color: var(--primary); border: 1px solid var(--primary); }
.upload-note { color: var(--text-muted); font-size: 12px; white-space: nowrap; }
.drop-mask {
  position: absolute; inset: 8px; z-index: 20;
  display: flex; align-items: center; justify-content: center;
  border: 2px dashed var(--primary); border-radius: 10px;
  background: rgba(242, 136, 35, 0.08); color: var(--primary);
  font-size: 14px; pointer-events: none;
}
.search-bar { display: flex; gap: 8px; }
.search-bar input { flex: 1; }
.search-bar select { padding: 5px 8px; font-size: 12px; }
.search-snippet {
  margin-top: 4px; color: var(--text-muted); font-size: 12px;
  line-height: 1.5; word-break: break-all;
}
.share-hint { color: var(--text-muted); font-size: 12px; }
.invalid-tag {
  margin-left: 6px; padding: 1px 6px; border-radius: 4px; font-size: 11px;
  background: var(--bg-subtle); color: var(--text-muted);
}
.small { padding: 5px 12px; font-size: 12px; }
.danger-btn { color: var(--danger); }

.mkdir-bar {
  padding: 10px 20px; background: var(--bg-subtle); border-bottom: 1px solid var(--border);
  display: flex; gap: 8px;
}

/* 目录下载进度：与上传提示同一条视觉层级 */
.dir-download-bar {
  padding: 8px 20px; background: var(--bg-subtle); border-bottom: 1px solid var(--border);
  display: flex; align-items: center; gap: 10px;
  font-size: 12px; color: var(--text-muted);
}
.dir-download-bar span { min-width: 0; }
.dir-download-current {
  flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dir-download-failed { color: var(--danger); }

.error { margin: 12px 20px; padding: 8px 12px; background: var(--danger-soft); color: var(--danger); border-radius: 6px; }
.notice {
  margin: 12px 20px 0; padding: 8px 12px; border-radius: 6px;
  background: var(--bg-subtle); color: var(--text-muted); font-size: 12px;
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}

.list-meta {
  padding: 6px 20px; background: var(--bg-subtle); border-bottom: 1px solid var(--border);
  display: flex; align-items: center; gap: 12px;
  font-size: 12px; color: var(--text-muted);
}
.count-text { flex: 1; }
.link-btn {
  background: none; border: none; padding: 0; cursor: pointer;
  color: var(--primary); font-size: 12px;
}
.link-btn:hover { text-decoration: underline; }

.file-list { flex: 1; overflow-y: auto; padding: 16px 20px; }
.loading, .empty { text-align: center; color: var(--text-muted); padding: 20px; }
table { width: 100%; border-collapse: collapse; }
thead th {
  text-align: left; padding: 8px 12px; font-size: 12px; color: var(--text-muted);
  border-bottom: 1px solid var(--border); font-weight: 500;
}
tbody td { padding: 10px 12px; border-bottom: 1px solid var(--divider); font-size: 13px; }
tbody tr:hover { background: var(--hover); }
.name .f-icon { margin-right: 6px; }
.ops { display: flex; gap: 5px; flex-wrap: wrap; }
.ops .small { padding: 4px 9px; }
.ops .synced-btn { color: var(--primary); border-color: var(--primary); }
/* 共享列表：名称列可换行，其余列不挤压 */
.share-table th { white-space: nowrap; }
.share-table td.nowrap { white-space: nowrap; }
.share-table td.name { min-width: 200px; word-break: break-all; }
.search-path { color: var(--text-muted); font-size: 12px; word-break: break-all; max-width: 360px; }
.load-more {
  display: flex; align-items: center; justify-content: center; gap: 10px;
  padding: 14px 0 4px; color: var(--text-muted); font-size: 12px;
}

.confirm-mask {
  position: fixed; inset: 0; z-index: 50;
  background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
}
.confirm-dialog {
  width: min(380px, 90vw); padding: 20px;
  background: var(--surface); border-radius: 10px;
  box-shadow: var(--shadow-2);
}
.confirm-dialog h3 { font-size: 15px; margin-bottom: 10px; }
.confirm-dialog p { font-size: 13px; line-height: 1.6; color: var(--text-muted); }
.confirm-dialog .confirm-error { margin-top: 8px; color: var(--danger); }
.confirm-dialog footer { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }

/* ============ 导航历史按钮 ============ */
.nav-bar { flex-wrap: wrap; row-gap: 6px; }
.nav-history { display: flex; align-items: center; gap: 4px; flex: 0 0 auto; }
.nav-history-btn { padding: 4px 8px; font-size: 12px; }
.nav-history-btn:disabled { opacity: 0.45; cursor: not-allowed; }

/* ============ 搜索高级筛选 ============ */
.search-area { display: flex; flex-direction: column; gap: 8px; }
.filter-toggle-active { border-color: var(--primary); color: var(--primary); }
.filter-count {
  display: inline-block; min-width: 16px; margin-left: 4px; padding: 0 4px;
  border-radius: 8px; background: var(--primary); color: #fff;
  font-size: 11px; line-height: 16px; text-align: center;
}
.filter-panel {
  display: flex; flex-direction: column; gap: 10px;
  padding: 10px 12px; background: var(--bg-subtle);
  border: 1px solid var(--border); border-radius: 8px;
}
.filter-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.filter-title { font-size: 12px; font-weight: 600; color: var(--text); }
.filter-badge { font-size: 11px; color: var(--primary); }
.filter-spacer { flex: 1; }
.filter-grid {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 8px 10px;
}
.filter-field { display: flex; flex-direction: column; gap: 3px; font-size: 12px; color: var(--text-muted); min-width: 0; }
.filter-field input { width: 100%; box-sizing: border-box; padding: 5px 8px; font-size: 12px; }
.filter-hint { font-size: 11px; color: var(--text-muted); line-height: 1.5; }

/* ============ 排序与视图切换 ============ */
.list-meta { flex-wrap: wrap; row-gap: 6px; }
.list-tools { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.sort-control { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
.sort-control select { padding: 3px 6px; font-size: 12px; }
.sort-hint { font-size: 11px; color: var(--text-muted); }
.view-switch { display: inline-flex; align-items: center; gap: 2px; padding: 2px; background: var(--surface-2); border: 1px solid var(--border); border-radius: 7px; }
.view-btn { padding: 3px 8px; font-size: 12px; background: transparent; color: var(--text-muted); border: none; border-radius: 5px; }
.view-btn:hover { background: var(--hover); color: var(--text); }
.view-btn.active { background: var(--primary); color: #fff; }

/* ============ 批量操作工具栏 ============ */
.batch-bar {
  padding: 8px 20px; background: var(--primary-soft, var(--bg-subtle));
  border-bottom: 1px solid var(--border);
  display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px;
  font-size: 12px; color: var(--text);
}
.batch-count { font-weight: 600; white-space: nowrap; }
.batch-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.batch-bar .small { padding: 4px 10px; font-size: 12px; }

/* ============ 多选列与文件视图 ============ */
.check-col { width: 34px; padding-left: 8px; padding-right: 4px; text-align: center; }
.check-col input { cursor: pointer; }
tbody tr.selected { background: var(--selected); }
.view-select-bar { margin-bottom: 10px; font-size: 12px; color: var(--text-muted); }
.view-select-bar label { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }
.files-grid {
  display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
  gap: 12px; align-items: stretch;
}
.files-columns {
  display: grid; grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px; align-items: start;
}
@media (max-width: 1100px) {
  .files-columns { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 760px) {
  .files-columns { grid-template-columns: 1fr; }
}
</style>
