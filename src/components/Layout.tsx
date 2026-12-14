import { useState, useEffect, useRef } from 'react'
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { BookOpen, Home, Library, Activity, Tag, LogOut, LogIn, Languages, Menu, X, Users, ShieldCheck, FileSignature, ChevronLeft, ChevronRight, Stethoscope } from 'lucide-react'
import { useAuth } from '../context/AuthContext'
import { resolvePermissions, type Permissions } from '../permissions'

const ESCUDO = '/Assets/logos/unimagdalena-escudo.png'
const SAYTA_LOGO = '/Assets/logos/sayta-logo.svg'

function canAccessPath(path: string, permissions: Permissions) {
  return (
    path === '/' ||
    path === '/acerca' ||
    path === '/login' ||
    path === '/registro' ||
    path === '/setup' ||
    path === '/perfil' ||
    ((path.startsWith('/traductor') || path.startsWith('/consulta')) && permissions.traduccion) ||
    (path.startsWith('/glosario') && permissions.glosario.leer) ||
    (path.startsWith('/entrenamiento') && permissions.modelosAsr.leer) ||
    ((path.startsWith('/dataset-audios') || path.startsWith('/dataset_audio') || path.startsWith('/etiquetado')) && permissions.datasetAudio.leer) ||
    (path.startsWith('/admin') && permissions.usuarios.gestionar)
  )
}

export default function Layout() {
  const { isAuthenticated, user, permissions, logout, refreshProfile } = useAuth()
  const navigate = useNavigate()
  const [menuOpen, setMenuOpen] = useState(false)
  const navRef = useRef<HTMLUListElement>(null)
  const [flechas, setFlechas] = useState({ izq: false, der: false })
  const location = useLocation()
  const routeValidationPending = useRef(false)

  const closeMenu = () => setMenuOpen(false)

  // Cerrar el menú al cambiar de ruta
  useEffect(() => { setMenuOpen(false) }, [location.pathname])

  // Revalidar rol/permisos en cada cambio de página para no mostrar ventanas
  // con permisos viejos si un administrador cambió la matriz.
  useEffect(() => {
    if (!isAuthenticated) return
    let cancelled = false
    routeValidationPending.current = true
    refreshProfile()
      .then(freshUser => {
        if (cancelled) return
        const freshPermissions = resolvePermissions(freshUser.rol, freshUser.permisos)
        if (!canAccessPath(location.pathname, freshPermissions)) navigate('/', { replace: true })
      })
      .catch(() => {
        if (!cancelled) navigate('/login', { replace: true, state: { from: location.pathname } })
      })
      .finally(() => {
        if (!cancelled) routeValidationPending.current = false
      })
    return () => {
      cancelled = true
      routeValidationPending.current = false
    }
  }, [isAuthenticated, location.pathname, navigate, refreshProfile])

  useEffect(() => {
    if (!isAuthenticated) return
    if (routeValidationPending.current) return
    if (!canAccessPath(location.pathname, permissions)) navigate('/', { replace: true })
  }, [isAuthenticated, location.pathname, navigate, permissions])

  // Cerrar con Escape y bloquear scroll de fondo cuando está abierto
  useEffect(() => {
    if (!menuOpen) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenuOpen(false) }
    window.addEventListener('keydown', onKey)
    document.body.style.overflow = 'hidden'
    return () => { window.removeEventListener('keydown', onKey); document.body.style.overflow = '' }
  }, [menuOpen])

  // Carrusel del menú: flechas visibles solo cuando hay ítems ocultos a ese lado
  useEffect(() => {
    const el = navRef.current
    if (!el) return
    const medir = () => setFlechas({ izq: el.scrollLeft > 4, der: el.scrollLeft + el.clientWidth < el.scrollWidth - 4 })
    medir()
    el.addEventListener('scroll', medir, { passive: true })
    window.addEventListener('resize', medir)
    const ro = new ResizeObserver(medir)
    ro.observe(el)
    el.querySelector('.nav-link-active')?.scrollIntoView({ block: 'nearest', inline: 'center' })
    return () => { el.removeEventListener('scroll', medir); window.removeEventListener('resize', medir); ro.disconnect() }
  }, [location.pathname, isAuthenticated, permissions])

  const desplazarNav = (dir: -1 | 1) => {
    const el = navRef.current
    if (el) el.scrollBy({ left: dir * Math.max(160, el.clientWidth * 0.6), behavior: 'smooth' })
  }

  const navLinkClass = ({ isActive }: { isActive: boolean }) =>
    `nav-link${isActive ? ' nav-link-active' : ''}`

  return (
    <div className="app">
      <a href="#main-content" className="skip-link">
        Saltar al contenido principal
      </a>

      <header className="header" role="banner">
        <div className="header-inner">
          <div className="header-brand">
            <a
              href="https://www.unimagdalena.edu.co"
              target="_blank"
              rel="noreferrer"
              className="header-uni-link"
              aria-label="Sitio oficial de la Universidad del Magdalena (abre en nueva pestaña)"
            >
              <img
                src={ESCUDO}
                alt="Universidad del Magdalena"
                className="logo-escudo"
                width="42"
                height="42"
              />
            </a>
            <div className="logo-divider" aria-hidden="true" />
            <NavLink to="/" className="header-sayta-link" aria-label="Ir al Traductor SAYTA">
              <img
                src={SAYTA_LOGO}
                alt="SAYTA"
                className="logo-sayta"
                height="25"
              />
            </NavLink>
          </div>

          <nav
            id="primary-nav"
            className={`header-nav${menuOpen ? ' is-open' : ''}`}
            aria-label="Navegación principal"
          >
            {flechas.izq && <button type="button" className="nav-arrow nav-arrow--left" aria-label="Ver opciones anteriores" onClick={() => desplazarNav(-1)}><ChevronLeft size={18} /></button>}
            <ul className="nav" role="list" ref={navRef}>
              <li>
                <NavLink to="/" end className={navLinkClass} onClick={closeMenu}>
                  <Home size={16} aria-hidden="true" /><span>Inicio</span>
                </NavLink>
              </li>
              {isAuthenticated && permissions.traduccion && (
                <li>
                  <NavLink to="/traductor" className={navLinkClass} onClick={closeMenu}>
                    <Languages size={16} aria-hidden="true" /><span>Traductor</span>
                  </NavLink>
                </li>
              )}
              {isAuthenticated && permissions.traduccion && (
                <li>
                  <NavLink to="/consulta" className={navLinkClass} onClick={closeMenu}>
                    <Stethoscope size={16} aria-hidden="true" /><span>Consulta</span>
                  </NavLink>
                </li>
              )}
              {isAuthenticated && permissions.glosario.leer && (
                <li>
                  <NavLink to="/glosario" className={navLinkClass} onClick={closeMenu}>
                    <Library size={16} aria-hidden="true" /><span>Glosario</span>
                  </NavLink>
                </li>
              )}
              {isAuthenticated && permissions.modelosAsr.leer && (
                <li>
                  <NavLink to="/entrenamiento" className={navLinkClass} onClick={closeMenu}>
                    <Activity size={16} aria-hidden="true" /><span>Entrenamiento</span>
                  </NavLink>
                </li>
              )}
              {isAuthenticated && permissions.datasetAudio.leer && (
                <li>
                  <NavLink to="/dataset-audios" className={navLinkClass} onClick={closeMenu}>
                    <Tag size={16} aria-hidden="true" /><span>Dataset</span>
                  </NavLink>
                </li>
              )}
              {isAuthenticated && permissions.usuarios.gestionar && (
                <>
                  <li>
                    <NavLink to="/admin/usuarios" className={navLinkClass} onClick={closeMenu}>
                      <Users size={16} aria-hidden="true" /><span>Usuarios</span>
                    </NavLink>
                  </li>
                  <li>
                    <NavLink to="/admin/roles" className={navLinkClass} onClick={closeMenu}>
                      <ShieldCheck size={16} aria-hidden="true" /><span>Permisos</span>
                    </NavLink>
                  </li>
                  <li>
                    <NavLink to="/admin/consentimientos" className={navLinkClass} onClick={closeMenu}>
                      <FileSignature size={16} aria-hidden="true" /><span>Consentimientos</span>
                    </NavLink>
                  </li>
                </>
              )}
              <li>
                <NavLink to="/acerca" className={navLinkClass} onClick={closeMenu}>
                  <BookOpen size={16} aria-hidden="true" /><span>Acerca de</span>
                </NavLink>
              </li>
            </ul>
            {flechas.der && <button type="button" className="nav-arrow nav-arrow--right" aria-label="Ver más opciones" onClick={() => desplazarNav(1)}><ChevronRight size={18} /></button>}
          </nav>

          <div className="header-actions">
            {isAuthenticated && user && (
              <NavLink to="/perfil" className="header-user-badge" title="Ver mi perfil" onClick={closeMenu}>
                {user.username} · {user.rol_display}
              </NavLink>
            )}
            {isAuthenticated ? (
              <button
                className="header-lock-btn"
                onClick={async () => { await logout(); navigate('/') }}
                title="Cerrar sesión" aria-label="Cerrar sesión"
              >
                <LogOut size={16} aria-hidden="true" /><span>Salir</span>
              </button>
            ) : (
              <button
                className="header-lock-btn"
                onClick={() => navigate('/login')}
                title="Iniciar sesión" aria-label="Iniciar sesión"
              >
                <LogIn size={16} aria-hidden="true" /><span>Ingresar</span>
              </button>
            )}
            <button
              className="header-menu-btn"
              onClick={() => setMenuOpen(o => !o)}
              aria-label={menuOpen ? 'Cerrar menú' : 'Abrir menú'}
              aria-expanded={menuOpen}
              aria-controls="primary-nav"
            >
              {menuOpen ? <X size={22} aria-hidden="true" /> : <Menu size={22} aria-hidden="true" />}
            </button>
          </div>
        </div>
      </header>

      {menuOpen && <div className="header-backdrop" onClick={closeMenu} aria-hidden="true" />}

      <main id="main-content" className="main" tabIndex={-1}>
        <Outlet />
      </main>

      <footer className="footer" role="contentinfo">
        <div className="footer-inner">
          <div className="footer-logos" aria-label="Logos institucionales">
            <img src={SAYTA_LOGO} alt="SAYTA" className="footer-logo footer-logo-sayta" height="26" />
            <div className="logo-divider" aria-hidden="true" style={{ background: 'var(--gray-200)' }} />
            <img src={ESCUDO} alt="Universidad del Magdalena · Acreditada en Alta Calidad" className="footer-logo" width="44" height="44" />
          </div>
          <p className="footer-text">
            © {new Date().getFullYear()} Universidad del Magdalena · SAYTA – Sistema de Audio y Traducción Ancestral
          </p>
          <p className="footer-subtext">Facultad de Ingeniería · Santa Marta, Colombia</p>
        </div>
      </footer>
    </div>
  )
}
