/** Dev-only entry for the bank primitives gallery (see Gallery.tsx). */
import { createRoot } from 'react-dom/client'
import '../../../index.css'
import './tokens.css'
import { Gallery } from './Gallery'

createRoot(document.getElementById('root')!).render(<div className="bk min-h-[100dvh]"><Gallery /></div>)
