import { createRoot } from 'react-dom/client'
import { useState } from 'react'
import { useLibraryStore } from '@renderer/stores/libraryStore'
import { useComparisonStore } from '@renderer/stores/comparisonStore'
import { ComparisonView } from '@renderer/views/ComparisonView'
import { ComparisonSettings } from '@renderer/components/comparison/Sources'
import { Toolbar } from '@renderer/components/Toolbar'
import { Sidebar } from '@renderer/components/Sidebar'
import '@renderer/styles/globals.css'
import '@renderer/styles/classic.css'

const noop = () => {}
useLibraryStore.setState({ trackCount: 3 })
function TestView() {
  const [settings, setSettings] = useState(false)
  const query = useComparisonStore(s => s.query)
  const setQuery = useComparisonStore(s => s.setQuery)
  return (
    <div
      className="window gl-sidebar-open"
      data-interface="glass"
      style={{ '--gl-content-l': '233px', '--gl-sb-pref': '229px' } as React.CSSProperties}
    >
      <div className="classic-frame">
        <Sidebar
          isOpen
          translucent
          selectedKey="comparison"
          setView={() => setSettings(false)}
          onSelectPlaylist={noop}
          onSelectArtist={noop}
          onSelectFavoriteTracks={noop}
          favoriteTracksCount={0}
          onConnectDevice={noop}
        />
        <div className="main-area with-sidebar">
          <Toolbar
            view={{ kind: 'comparison' }}
            history={[{ kind: 'comparison' }]}
            idx={0}
            onBack={noop}
            onForward={noop}
            onNavigate={() => setSettings(true)}
            searchQuery=""
            onSearchQueryChange={noop}
            searchScope="view"
            onSearchScopeChange={noop}
            viewQuery={query}
            onViewQueryChange={setQuery}
            viewQueryable
            sidebarOpen
            onToggleSidebar={noop}
            playerPaneOpen={false}
            canTogglePlayerPane={false}
            onTogglePlayerPane={noop}
            activityOpen={false}
            activityActiveCount={0}
            activityUnreadCount={0}
            onToggleActivityCenter={noop}
            contentScrolled={false}
          />
          <div className="content">{settings ? <ComparisonSettings /> : <ComparisonView />}</div>
        </div>
      </div>
    </div>
  )
}
createRoot(document.getElementById('root')!).render(<TestView />)
