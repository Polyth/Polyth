package com.polyth.mobile;

import android.content.Context;
import android.view.ActionMode;
import android.view.Menu;
import android.view.MenuInflater;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.widget.PopupMenu;

/**
 * Leaves out Android's floating menu over selected words (Copy, Share, Web
 * search) where the page has a strip of actions of its own beside them:
 * apps/web systemSelectionMenu.ts says so when a touch lands in a conversation.
 * Everywhere else, every text field above all, the system menu stays.
 *
 * The Link page has no Capacitor bridge, so this is an object of its own on the
 * page. Any page or frame can reach it, so it takes one switch and answers
 * nothing: the most a page can do is leave out the menu over its own words.
 * Mirrors PolythWebView on iOS.
 */
public final class PolythSelectionMenu {
    /** The page's name for it. */
    static final String NAME = "polythSelectionMenu";

    /** Written on the WebView's JavaScript thread, read on the main thread. */
    private volatile boolean pageOwns;

    @JavascriptInterface
    public void own(boolean owns) {
        pageOwns = owns;
    }

    /** A new document has said nothing yet. */
    void reset() {
        pageOwns = false;
    }

    /** What stands in for the system's floating menu, or null to let it show. */
    ActionMode instead(View page, ActionMode.Callback callback, int type) {
        return pageOwns && type == ActionMode.TYPE_FLOATING ? new Unseen(page, callback) : null;
    }

    /**
     * A menu that is open and draws nothing. The WebView drops the selection
     * when it gets no menu at all, and when its menu is finished, so it is told
     * of the end like by any other.
     */
    private static final class Unseen extends ActionMode {
        private final Context context;
        private final ActionMode.Callback callback;
        private final Menu menu;
        private boolean finished;

        Unseen(View page, ActionMode.Callback callback) {
            this.context = page.getContext();
            this.callback = callback;
            this.menu = new PopupMenu(context, page).getMenu();
            setType(TYPE_FLOATING);
        }

        @Override
        public void finish() {
            if (finished) return;
            finished = true;
            callback.onDestroyActionMode(this);
        }

        @Override
        public Menu getMenu() {
            return menu;
        }

        @Override
        public MenuInflater getMenuInflater() {
            return new MenuInflater(context);
        }

        @Override public void invalidate() {}
        @Override public void setTitle(CharSequence title) {}
        @Override public void setTitle(int resId) {}
        @Override public void setSubtitle(CharSequence subtitle) {}
        @Override public void setSubtitle(int resId) {}
        @Override public void setCustomView(View view) {}
        @Override public CharSequence getTitle() { return null; }
        @Override public CharSequence getSubtitle() { return null; }
        @Override public View getCustomView() { return null; }
    }
}
