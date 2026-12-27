/**
 * The hour a new rule on a schedule starts with on the screen: the company's choice (`automation.new_rule_time`),
 * 07:00 unless it says otherwise. A rule that exists keeps its own hour, and a caller that names an hour is taken at
 * its word. Nothing is imported here, so the settings can ask what an hour is.
 */
export const NEW_RULE_TIME_SETTING = 'automation.new_rule_time';
export const NEW_RULE_TIME_DEFAULT = '07:00';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
/** `HH:MM`, 00:00 to 23:59. */
export const isRuleTime = (raw: unknown): raw is string => typeof raw === 'string' && TIME.test(raw);
