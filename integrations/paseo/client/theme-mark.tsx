import type { PluginButtonIconProps } from '@getpaseo/plugin/client';
import { Icon } from '@getpaseo/plugin/client/react-native';
import { TetherMark } from './mark';
import { useThemeReport } from './use-theme-report';

export function ThemeMark(props: PluginButtonIconProps) {
  useThemeReport(props);
  return <TetherMark size={props.size} />;
}

export function DocumentNoticeIcon(props: PluginButtonIconProps) {
  useThemeReport(props);
  return <Icon name="FileText" size={props.size} color={props.color} />;
}
