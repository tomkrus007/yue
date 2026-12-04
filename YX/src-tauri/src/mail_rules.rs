//! 邮件到达规则（自定义过滤）。
//!
//! 纯逻辑模块：不连 IMAP、不读数据库，方便单测。规则只在「收件箱增量同步到新邮件」
//! 时执行一次，按 `position` 顺序取第一条命中的启用规则，避免同封邮件被多条规则
//! 反复搬来搬去。
//!
//! 条件都是大小写不敏感的子串/全等匹配；空值条件一律视为不匹配，
//! 防止配置写漏一半就把整箱邮件搬走。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailRuleCondition {
    /// `from` / `to` / `cc` / `subject` / `any`
    pub field: String,
    /// `contains` / `equals`
    #[serde(default = "default_op")]
    pub op: String,
    #[serde(default)]
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailRule {
    pub id: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// `all`（全部满足）/ `any`（任一满足）
    #[serde(default = "default_mode")]
    pub match_mode: String,
    #[serde(default)]
    pub conditions: Vec<MailRuleCondition>,
    /// `move` / `trash` / `junk` / `delete` / `read`
    pub action: String,
    /// `move` 的目标文件夹（IMAP 原始名，含 modified UTF-7）。
    #[serde(default)]
    pub target: String,
    /// 执行动作后是否顺带标记已读（`move` 时生效）。
    #[serde(default)]
    pub mark_read: bool,
}

fn default_op() -> String {
    "contains".into()
}

fn default_true() -> bool {
    true
}

fn default_mode() -> String {
    "all".into()
}

/// 规则匹配用的邮件头信息。
#[derive(Debug, Default, Clone)]
pub struct MailHeaders {
    pub from: String,
    pub from_address: String,
    pub to: String,
    pub cc: String,
    pub subject: String,
}

/// 第一条命中规则要做的事；目标文件夹在 IMAP 侧解析（Trash/Junk 需要 LIST）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RuleAction {
    Move(String),
    Trash,
    Junk,
    Delete,
    MarkRead,
}

pub struct RuleHit<'a> {
    pub rule: &'a MailRule,
    pub action: RuleAction,
}

impl MailRule {
    /// 条件是否命中。没有任何有效条件时不命中。
    pub fn matches(&self, headers: &MailHeaders) -> bool {
        let checks: Vec<bool> = self
            .conditions
            .iter()
            .filter(|condition| !condition.value.trim().is_empty())
            .map(|condition| condition.matches(headers))
            .collect();
        if checks.is_empty() {
            return false;
        }
        if self.match_mode.eq_ignore_ascii_case("any") {
            checks.iter().any(|hit| *hit)
        } else {
            checks.iter().all(|hit| *hit)
        }
    }
}

impl MailRuleCondition {
    fn matches(&self, headers: &MailHeaders) -> bool {
        let value = self.value.trim();
        if value.is_empty() {
            return false;
        }
        let fields: &[&str] = match self.field.to_ascii_lowercase().as_str() {
            "from" if self.op.eq_ignore_ascii_case("equals") => {
                &[headers.from_address.as_str(), headers.from.as_str()]
            }
            "from" => &[headers.from.as_str()],
            "to" => &[headers.to.as_str()],
            "cc" => &[headers.cc.as_str()],
            "subject" => &[headers.subject.as_str()],
            "any" => &[
                headers.from.as_str(),
                headers.to.as_str(),
                headers.cc.as_str(),
                headers.subject.as_str(),
            ],
            _ => return false,
        };
        if self.op.eq_ignore_ascii_case("equals") {
            fields
                .iter()
                .any(|field| field.trim().eq_ignore_ascii_case(value))
        } else {
            let needle = value.to_lowercase();
            fields
                .iter()
                .any(|field| field.to_lowercase().contains(&needle))
        }
    }
}

/// 返回第一条命中的启用规则；`rules` 需已按优先级排序。
pub fn first_hit<'a>(rules: &'a [MailRule], headers: &MailHeaders) -> Option<RuleHit<'a>> {
    rules.iter().filter(|rule| rule.enabled).find_map(|rule| {
        if !rule.matches(headers) {
            return None;
        }
        let action = match rule.action.as_str() {
            "move" if !rule.target.trim().is_empty() => {
                RuleAction::Move(rule.target.trim().to_string())
            }
            "trash" => RuleAction::Trash,
            "junk" => RuleAction::Junk,
            "delete" => RuleAction::Delete,
            "read" => RuleAction::MarkRead,
            // 配置不完整（例如 move 没选目标）时跳过，宁可漏判也不误删。
            _ => return None,
        };
        Some(RuleHit { rule, action })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(id: &str, conditions: Vec<(&str, &str)>, action: &str) -> MailRule {
        MailRule {
            id: id.into(),
            name: id.into(),
            enabled: true,
            match_mode: "all".into(),
            conditions: conditions
                .into_iter()
                .map(|(field, value)| MailRuleCondition {
                    field: field.into(),
                    op: "contains".into(),
                    value: value.into(),
                })
                .collect(),
            action: action.into(),
            target: if action == "move" {
                "Projects".into()
            } else {
                String::new()
            },
            mark_read: false,
        }
    }

    fn headers(from: &str, to: &str, cc: &str, subject: &str) -> MailHeaders {
        MailHeaders {
            from: from.into(),
            from_address: String::new(),
            to: to.into(),
            cc: cc.into(),
            subject: subject.into(),
        }
    }

    #[test]
    fn conditions_are_case_insensitive_and_support_any() {
        let message = headers("Alice <a@corp.com>", "me@corp.com", "", "Quarterly Report");
        let mut all = rule("all", vec![("from", "alice"), ("subject", "report")], "move");
        assert!(all.matches(&message));
        all.match_mode = "any".into();
        let mut any = all.clone();
        any.conditions = vec![
            MailRuleCondition {
                field: "from".into(),
                op: "contains".into(),
                value: "nobody".into(),
            },
            MailRuleCondition {
                field: "subject".into(),
                op: "contains".into(),
                value: "report".into(),
            },
        ];
        assert!(any.matches(&message));
        assert!(all.matches(&message));
        let to = headers("x@y.z", "Me@Corp.com", "", "hi");
        let mut equals = rule("eq", vec![("to", "me@corp.com")], "read");
        equals.conditions[0].op = "equals".into();
        assert!(equals.matches(&to), "整段地址相等时命中（大小写不敏感）");
        let wrapped = headers("x@y.z", "Me <Me@Corp.com>", "", "hi");
        assert!(!equals.matches(&wrapped), "整段地址不等于纯邮箱");
        equals.conditions[0].op = "contains".into();
        assert!(equals.matches(&wrapped));
    }

    #[test]
    fn empty_conditions_never_match() {
        let message = headers("a@b.c", "d@e.f", "", "hi");
        assert!(!rule("empty", vec![], "trash").matches(&message));
        assert!(!rule("blank", vec![("from", "  ")], "trash").matches(&message));
        assert!(first_hit(&[rule("blank", vec![("from", "")], "trash")], &message).is_none());
    }

    #[test]
    fn first_enabled_matching_rule_wins() {
        let message = headers("boss@corp.com", "me@corp.com", "", "urgent");
        let mut disabled = rule("skip", vec![("from", "boss")], "delete");
        disabled.enabled = false;
        let rules = vec![
            disabled,
            rule("move", vec![("from", "boss")], "move"),
            rule("later", vec![("from", "boss")], "trash"),
        ];
        let hit = first_hit(&rules, &message).unwrap();
        assert_eq!(hit.rule.id, "move");
        assert_eq!(hit.action, RuleAction::Move("Projects".into()));
    }

    #[test]
    fn incomplete_move_rule_is_skipped() {
        let message = headers("boss@corp.com", "me@corp.com", "", "urgent");
        let mut targetless = rule("bad", vec![("from", "boss")], "move");
        targetless.target = String::new();
        let rules = vec![
            targetless,
            rule("read", vec![("from", "boss")], "read"),
        ];
        assert_eq!(first_hit(&rules, &message).unwrap().action, RuleAction::MarkRead);
    }

    #[test]
    fn rules_roundtrip_through_json() {
        let original = rule("r1", vec![("subject", "账单")], "move");
        let text = serde_json::to_string(&original).unwrap();
        let parsed: MailRule = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed, original);
        // 旧数据缺字段时用默认值，不应解析失败。
        let parsed: MailRule = serde_json::from_str(
            r#"{"id":"r2","name":"旧规则","action":"read"}"#,
        )
        .unwrap();
        assert!(parsed.enabled);
        assert_eq!(parsed.match_mode, "all");
        assert!(parsed.conditions.is_empty());
    }
}
