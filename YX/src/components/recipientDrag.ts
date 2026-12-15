/**
 * 收件人字段的实例编号。
 *
 * 拖拽用指针事件自行实现（HTML5 `dragstart/drop` 在 macOS 的 WKWebView 里对
 * `<span>` 标签不可靠），跨字段搬运靠自定义 DOM 事件完成，不需要共享拖拽状态。
 * 这里只保留一个自增编号，用来区分「同一栏内排序」和「跨栏搬运」。
 */

let fieldSeq = 0

export function nextFieldId(): number {
  fieldSeq += 1
  return fieldSeq
}
