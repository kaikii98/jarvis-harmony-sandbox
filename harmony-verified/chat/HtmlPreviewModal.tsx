import type { ComponentType } from 'react';
import { useMemo, useState } from 'react';
import { Modal, Platform, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import type { WebViewProps } from 'react-native-webview';
import { ScalePressable } from '@/components/ui';
import { spacing } from '@/constants/theme';
import { useColorTheme } from '@/hooks/useColorTheme';

export const HTML_PREVIEW_ACCENT = '#0F766E';

export type HtmlPreviewModalProps = {
  visible: boolean;
  html: string;
  title?: string;
  onClose: () => void;
};

/** 仅放行 about:blank / data:；其余（http、intent、自定义 scheme）一律拦截。 */
export function shouldAllowPreviewRequest(url: string): boolean {
  const n = url.trim().toLowerCase();
  return n === 'about:blank' || n.startsWith('about:blank#') || n.startsWith('data:text/html');
}

const PREVIEW_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; " +
  "img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; " +
  "form-action 'none'; base-uri 'none'";

/** 注入 CSP 与 viewport（禁网络外联，保留内联 style/script/Canvas/SVG）。 */
export function buildPreviewDocument(html: string): string {
  const meta =
    `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">` +
    '<meta name="viewport" content="width=device-width, initial-scale=1">';
  const stripped = html.replace(/<base\b[^>]*>/gi, '');
  if (/<head[^>]*>/i.test(stripped)) {
    return stripped.replace(/<head[^>]*>/i, (m) => `${m}${meta}`);
  }
  if (/<html[^>]*>/i.test(stripped)) {
    return stripped.replace(/<html[^>]*>/i, (m) => `${m}<head>${meta}</head>`);
  }
  return `<!doctype html><html><head>${meta}</head><body>${stripped}</body></html>`;
}

function resolveWebView(): ComponentType<WebViewProps> | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('react-native-webview') as {
      WebView?: ComponentType<WebViewProps>;
      default?: ComponentType<WebViewProps>;
    };
    return mod.WebView ?? mod.default ?? null;
  } catch {
    return null;
  }
}

export function HtmlPreviewModal({ visible, html, title = 'HTML 预览', onClose }: HtmlPreviewModalProps) {
  const theme = useColorTheme();
  const insets = useSafeAreaInsets();
  // 鸿蒙全屏 Modal 内 SafeAreaView 顶部 inset 可能为 0，标题栏会顶到状态栏，给保底值。
  const topInset = Math.max(insets.top, Platform.OS === 'harmony' ? 32 : 0);
  const [showSource, setShowSource] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const WebViewComponent = useMemo(() => resolveWebView(), []);
  const documentHtml = useMemo(() => buildPreviewDocument(html), [html]);
  const webViewAvailable = WebViewComponent !== null;
  const sourceMode = showSource || !webViewAvailable;

  const handleClose = () => {
    setShowSource(false);
    onClose();
  };

  const actionStyle = [styles.action, { color: HTML_PREVIEW_ACCENT }];

  return (
    <Modal animationType="slide" onRequestClose={handleClose} presentationStyle="fullScreen" visible={visible}>
      <SafeAreaView
        style={[styles.safe, { backgroundColor: theme.colors.bg }]}
        testID="html-preview-modal"
      >
        <View
          style={[
            styles.header,
            { borderBottomColor: theme.colors.cardBorder, height: 48 + topInset, paddingTop: topInset },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[styles.title, { color: theme.colors.text }]}
            testID="html-preview-title"
          >
            {title}
          </Text>
          <View style={styles.actions}>
            {webViewAvailable ? (
              <>
                <ScalePressable
                  accessibilityLabel="重新加载"
                  accessibilityRole="button"
                  hitSlop={6}
                  onPress={() => setReloadKey((k) => k + 1)}
                  testID="html-preview-reload"
                >
                  <Text style={actionStyle}>重新加载</Text>
                </ScalePressable>
                <ScalePressable
                  accessibilityLabel={showSource ? '切换到预览' : '查看源码'}
                  accessibilityRole="button"
                  hitSlop={6}
                  onPress={() => setShowSource((v) => !v)}
                  testID="html-preview-toggle"
                >
                  <Text style={actionStyle}>{showSource ? '预览' : '查看源码'}</Text>
                </ScalePressable>
              </>
            ) : null}
            <ScalePressable
              accessibilityLabel="关闭"
              accessibilityRole="button"
              hitSlop={6}
              onPress={handleClose}
              testID="html-preview-close"
            >
              <Text style={[styles.action, { color: theme.colors.textSecondary }]}>关闭</Text>
            </ScalePressable>
          </View>
        </View>

        {sourceMode ? (
          <ScrollView contentContainerStyle={styles.sourceBody} testID="html-preview-source">
            {!webViewAvailable ? (
              <Text style={[styles.notice, { color: theme.colors.textSecondary }]} testID="html-preview-fallback">
                当前环境不支持 WebView，已为你展示源码。
              </Text>
            ) : null}
            <Text selectable style={[styles.code, { color: theme.colors.text }]}>
              {html}
            </Text>
          </ScrollView>
        ) : WebViewComponent !== null ? (
          <WebViewComponent
            key={reloadKey}
            allowFileAccess={false}
            domStorageEnabled
            javaScriptEnabled
            mixedContentMode="never"
            onShouldStartLoadWithRequest={(req) => shouldAllowPreviewRequest(req.url)}
            originWhitelist={['about:blank']}
            setSupportMultipleWindows={false}
            source={{ html: documentHtml }}
            style={styles.webview}
            testID="html-preview-webview"
          />
        ) : null}
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  header: {
    alignItems: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    height: 48,
    justifyContent: 'space-between',
    paddingHorizontal: spacing.page,
  },
  title: { flex: 1, fontSize: 16, fontWeight: '600', marginRight: spacing.sm },
  actions: { alignItems: 'center', flexDirection: 'row', gap: spacing.md },
  action: { fontSize: 14, fontWeight: '500' },
  webview: { backgroundColor: '#FFFFFF', flex: 1 },
  sourceBody: { padding: spacing.md },
  notice: { fontSize: 13, marginBottom: spacing.sm },
  code: { fontFamily: 'Courier', fontSize: 12, lineHeight: 18 },
});
