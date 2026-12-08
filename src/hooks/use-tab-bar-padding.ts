import { Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

/**
 * Extra bottom padding for screens inside the tab bar. The tabs are native, so the bar floats
 * over the page while iOS keeps the system's automatic scroll insets from ever being applied
 * here; without this the last rows sit underneath the bar forever. 49 is the standard height
 * of the UITabBar itself; the home-indicator area comes from the safe-area inset.
 */
export function useTabBarPadding(): number {
  const insets = useSafeAreaInsets();
  return Platform.OS === 'ios' ? insets.bottom + 49 : 0;
}
