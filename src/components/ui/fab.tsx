import { Platform, Pressable, StyleSheet } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Icon, type IconName } from '@/components/ui/icon';
import { Spacing } from '@/constants/theme';
import { useTabBarPadding } from '@/hooks/use-tab-bar-padding';
import { useTheme } from '@/hooks/use-theme';

type FabProps = {
  icon: IconName;
  label: string;
  onPress: () => void;
};

/** Floating action button, like the web UI's "+" button. */
export function Fab({ icon, label, onPress }: FabProps) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const tabPadBottom = useTabBarPadding();
  // Absolute positioning ignores the screen's own padding, so the tab bar height has to be
  // added again here (Android's tab bar doesn't float over the page; only the system inset).
  const bottom = Platform.OS === 'ios' ? tabPadBottom : insets.bottom;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => [
        styles.fab,
        {
          bottom: Spacing.three + bottom,
          backgroundColor: pressed ? theme.primaryPressed : theme.primary,
        },
      ]}>
      <Icon name={icon} color={theme.onPrimary} size={24} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  fab: {
    position: 'absolute',
    right: Spacing.three,
    width: 44,
    height: 44,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 4,
  },
});
