<script setup lang="ts">
defineProps<{ name: string }>()

const paths: Record<string, string> = {
  close: 'M6 6l12 12M18 6 6 18',
  select: 'M4 4h16v16H4z',
  checked: 'M4 4h16v16H4zM7 12l3 3 7-7',
  edit: 'M4 20l1-5L16 4l4 4L9 19zM14 6l4 4',
  folder: 'M3 6h7l2 2h9v12H3z',
  rules: 'M4 6h16M4 12h16M4 18h16M8 4v4m8 2v4m-6 2v4',
  settings: 'M10 3h4l1 3 3 1 3 1v4l-3 2-1 3-1 4h-4l-2-3-3-1-4-1v-4l3-2 1-3zM15 12a3 3 0 1 0-6 0 3 3 0 1 0 6 0',
  archive: 'M3 4h18v4H3zM5 8v12h14V8m-9 4h4',
  trash: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
  check: 'M4 12l5 5L20 6',
  refresh: 'M20 9a8 8 0 1 0 0 6m0-11v5h-5',
  reply: 'M9 5l-6 6 6 6v-4c6 0 9 1 12 5-1-7-5-9-12-9z',
  replyAll: 'M11 5l-6 6 6 6v-4c5 0 8 1 10 5-1-7-4-9-10-9zM5 6l-4 5 4 5',
  forward: 'M15 5l6 6-6 6v-4c-6 0-9 1-12 5 1-7 5-9 12-9z',
  mail: 'M3 5h18v14H3zM3 6l9 7 9-7',
  move: 'M3 6h7l2 2h9v12H3zM8 14h8m-3-3 3 3-3 3',
  plus: 'M12 5v14M5 12h14',
  save: 'M4 3h13l3 3v15H4zM8 3v6h8V3M8 21v-7h8v7',
  send: 'M22 2l-7 20-4-9-9-4 20-7ZM22 2 11 13',
  paperclip: 'M8 14l7-7a2 2 0 0 1 3 3l-9 9a4 4 0 0 1-6-6l10-10',
  history: 'M3 4v5h5m-5 0a9 9 0 1 1 0 6m9-8v5l3 2',
  video: 'M3 6h12v12H3zM15 10l6-4v12l-6-4',
  smile: 'M21 12a9 9 0 1 0-18 0 9 9 0 1 0 18 0M8 14a4 4 0 0 0 8 0M9 9h.01M15 9h.01',
  users: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M13 7a4 4 0 1 0-8 0 4 4 0 0 0 8 0m9 14v-2a4 4 0 0 0-3-4m-2-12a4 4 0 0 1 0 8',
  at: 'M16 8v6a2 2 0 0 0 4 0v-2a8 8 0 1 0-4 7m0-7a4 4 0 1 0-8 0 4 4 0 1 0 8 0',
  bold: 'M6 4h7a4 4 0 0 1 0 8H6zm0 8h8a4 4 0 0 1 0 8H6z',
  italic: 'M11 4h8M5 20h8m-3 0 4-16',
  underline: 'M6 3v8a6 6 0 0 0 12 0V3M4 21h16',
  strike: 'M17 6c-2-5-13-4-11 2m0 10c3 5 14 3 12-2M3 12h18',
  list: 'M8 5h12M8 12h12M8 19h12M4 5h.01M4 12h.01M4 19h.01',
  ordered: 'M9 5h11M9 12h11M9 19h11M3 4l1-1v5m-1 4h2v2l-2 2h2',
  quote: 'M3 6h7v7l-4 5M14 6h7v7l-4 5M3 6v7h7m4-7v7h7',
  link: 'M10 13l4-4m-6 7-2 2a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0m4 0 2-2a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0',
  image: 'M3 5h18v14H3zM3 16l5-5 4 4 3-3 6 6M8 9h.01',
  floatLeft: 'M4 5h8v8H4zM14 7h6M14 11h6M4 17h16M4 21h10',
  floatRight: 'M12 5h8v8h-8zM4 7h6M4 11h6M4 17h16M10 21h10',
  alignLeft: 'M4 6h16M4 12h10M4 18h16',
  alignCenter: 'M4 6h16M7 12h10M4 18h16',
  alignRight: 'M4 6h16M10 12h10M4 18h16',
  chevronLeft: 'M15 5l-7 7 7 7',
  chevronRight: 'M9 5l7 7-7 7',
  zoomIn: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14M20.5 20.5 16 16M8 11h6M11 8v6',
  zoomOut: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14M20.5 20.5 16 16M8 11h6',
  fit: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  download: 'M12 3v12M6 11l6 6 6-6M4 21h16',
}
</script>

<template>
  <svg class="app-icon" width="16" height="16" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"
    aria-hidden="true" focusable="false">
    <path :d="paths[name]" />
  </svg>
</template>

<style>
.app-icon { flex: none; vertical-align: middle; }
button:has(> .app-icon) { white-space: nowrap; }
</style>
