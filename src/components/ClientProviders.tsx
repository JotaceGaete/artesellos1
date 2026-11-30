'use client';

import { CartProvider } from '@/lib/cartContext';
import { FavoritesProvider } from '@/lib/favoritesContext';
import Navbar from '@/components/Navbar';
import Footer from '@/components/Footer';
import TopBanner from '@/components/TopBanner';
import ChatInterface from '@/components/ChatInterface';
import { WholesaleLevelBanner } from '@/components/wholesale/WholesalePrice';
import FloatingWhatsApp from '@/components/seo/FloatingWhatsApp';
import GlobalConversionCta from '@/components/seo/GlobalConversionCta';
import { usePathname } from 'next/navigation';

export default function ClientProviders({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const isAdminRoute = pathname?.startsWith('/admin');
  // En /consultas el chat de atención ya es la página completa: se oculta el flotante para no sobrecargar la pantalla.
  const isConsultasRoute = pathname === '/consultas';

  if (isAdminRoute) {
    return (
      <CartProvider>
        <FavoritesProvider>
          {children}
        </FavoritesProvider>
      </CartProvider>
    );
  }

  return (
    <CartProvider>
      <FavoritesProvider>
        <div className={isConsultasRoute ? "h-[100dvh] flex flex-col overflow-hidden" : "min-h-screen flex flex-col"}>
          <TopBanner />
          <Navbar />
          <WholesaleLevelBanner />
          <main className={isConsultasRoute ? "flex-1 min-h-0 overflow-hidden [&>main]:h-full" : "flex-1"}>
            {children}
          </main>
          {!isConsultasRoute && (
            <div className="hidden md:block">
              <GlobalConversionCta />
              <Footer />
            </div>
          )}
          {!isConsultasRoute && <FloatingWhatsApp />}
          {!isConsultasRoute && <ChatInterface />}
        </div>
      </FavoritesProvider>
    </CartProvider>
  );
}

