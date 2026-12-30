import { Stack } from 'expo-router';
import { LocalWorkbenchScreen } from '@/features/workbench/LocalWorkbenchScreen';

export default function WorkbenchRoute() {
  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <LocalWorkbenchScreen />
    </>
  );
}
