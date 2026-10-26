import type { PluginButtonIconProps } from '@getpaseo/plugin/client';
import { Icon } from '@getpaseo/plugin/client/react-native';
import { Image } from 'react-native';
import { iconFolio } from '../../../src/web/icons';
import { useThemeReport } from './use-theme-report';

export function ThemeMark(props: PluginButtonIconProps) {
  useThemeReport(props);
  const uri = 'data:image/svg+xml,' + encodeURIComponent(iconFolio.replaceAll('currentColor', props.color));
  return <Image source={{ uri }} style={{ width: props.size, height: props.size }} accessibilityIgnoresInvertColors />;
}

export function DocumentNoticeIcon(props: PluginButtonIconProps) {
  useThemeReport(props);
  return <Icon name="FileText" size={props.size} color={props.color} />;
}
