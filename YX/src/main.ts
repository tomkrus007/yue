import { createApp } from 'vue'
import AppIcon from './components/AppIcon.vue'
import { createPinia } from 'pinia'
import { createRouter, createWebHashHistory } from 'vue-router'
import App from './App.vue'
import LoginView from './views/LoginView.vue'
import ChatView from './views/ChatView.vue'
import ContactsView from './views/ContactsView.vue'
import ContactDetailView from './views/ContactDetailView.vue'
import DiskView from './views/DiskView.vue'
import MailView from './views/MailView.vue'
import ComposeView from './views/ComposeView.vue'
import CalendarView from './views/CalendarView.vue'
import AppsView from './views/AppsView.vue'
import ZtView from './views/ZtView.vue'
import WemeetView from './views/WemeetView.vue'
import ImagePreviewView from './views/ImagePreviewView.vue'
import CalendarReminderView from './views/CalendarReminderView.vue'
import { installLogCapture } from './services/app-log'
import './assets/styles.css'

// 接管 console.* 与未捕获异常，让它们都能在「更多 → 日志」窗口里看到
installLogCapture()

const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/', redirect: '/login' },
    { path: '/login', component: LoginView },
    { path: '/chat', component: ChatView, meta: { requiresAuth: true } },
    { path: '/mail', component: MailView, meta: { requiresAuth: true } },
    // 独立写信窗口：内容由主窗口经 Rust 暂存，页面本身不需要 AccessToken
    { path: '/compose', component: ComposeView },
    // 独立图片预览窗口：同样是 Rust 暂存图片元数据，窗口自己取图
    { path: '/preview', component: ImagePreviewView },
    // 独立日程提醒窗口：内容由主窗口经 Rust 暂存，页面本身不需要 AccessToken
    { path: '/reminder', component: CalendarReminderView },
    { path: '/calendar', component: CalendarView, meta: { requiresAuth: true } },
    { path: '/contacts', component: ContactsView, meta: { requiresAuth: true } },
    {
      path: '/contact/:kind/:id',
      component: ContactDetailView,
      meta: { requiresAuth: true },
    },
    { path: '/disk', component: DiskView, meta: { requiresAuth: true } },
    { path: '/apps', component: AppsView, meta: { requiresAuth: true } },
    { path: '/zt', component: ZtView, meta: { requiresAuth: true } },
    { path: '/wemeet', component: WemeetView, meta: { requiresAuth: true } },
  ],
})

router.beforeEach((to) => {
  if (to.meta.requiresAuth) {
    const token = localStorage.getItem('AccessToken')
    if (!token) return '/login'
  }
})

// 记住最后停留的页面：登录完成后回到原页面（重启续读场景）。
router.afterEach((to) => {
  if (to.meta.requiresAuth && to.path !== '/login') {
    localStorage.setItem('yx.lastRoute', to.fullPath)
  }
})

createApp(App).component('AppIcon', AppIcon).use(createPinia()).use(router).mount('#app')
