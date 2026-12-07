import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Bot,
  KeyRound,
  LoaderCircle,
  MessageCircle,
  Minimize2,
  Plus,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useAppContext } from '../../context/AppContext';
import { getUserGeminiKey } from '../../lib/geminiKey';
import {
  askCrmAssistant,
  loadCrmSupplierSnapshot,
  type CrmAssistantData,
  type CrmSupplierSnapshot,
} from '../../features/crmAssistant/CrmAssistantService';
import { DirectorAiResponseViewer } from '../../features/director/presentation/DirectorAiResponseViewer';
import { isCrmModuleAvailable } from '../../config/crmModuleAccess';
import './CrmGeminiAssistant.css';

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  time: string;
}

const CRM_ROLES = ['Directeur', 'Directeur adjoint', 'Responsable', 'Commercial', 'SuperAdmin'];
const nowTime = () => new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

function welcomeMessage(name?: string): ChatMessage {
  return {
    id: 'welcome',
    role: 'assistant',
    text: `Bonjour${name ? ` ${name}` : ''} ! Je peux répondre à vos questions sur les clients, devis, factures et modules CRM auxquels votre compte a accès.`,
    time: nowTime(),
  };
}

function displayError(error: unknown): string {
  return error instanceof Error ? error.message : 'Une erreur inattendue est survenue.';
}

export function CrmGeminiAssistant() {
  const { currentUser } = useAuth();
  const {
    clients,
    quotes,
    sales,
    invoices,
    invoicePayments,
    crmTiers,
    crmPrestations,
    crmCaisse,
    crmCommissions,
    crmArticles,
    crmMaintenance,
    loading: crmLoading,
  } = useAppContext();
  const navigate = useNavigate();

  const [isOpen, setIsOpen] = useState(false);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>(() => [welcomeMessage(currentUser?.name)]);
  const [supplierSnapshot, setSupplierSnapshot] = useState<CrmSupplierSnapshot | undefined>();
  const [supplierLoaded, setSupplierLoaded] = useState(false);
  const [supplierLoadError, setSupplierLoadError] = useState<string | undefined>();
  const endOfMessagesRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const hasCrmRole = !!currentUser && CRM_ROLES.includes(currentUser.role);
  const canReadSupplierInvoices = !!currentUser
    && isCrmModuleAvailable('crmSupFacturesEnabled', currentUser.role)
    && currentUser.crmSupFacturesEnabled !== false;
  const quickQuestions = [
    ...(currentUser
      && isCrmModuleAvailable('crmFacturationEnabled', currentUser.role)
      && currentUser.crmFacturationEnabled !== false
      ? ['Quel est le total payé et le reste dû par client ?']
      : []),
    ...(canReadSupplierInvoices ? ['Quelles factures fournisseurs sont encore à payer ?'] : []),
    ...(currentUser
      && isCrmModuleAvailable('crmPrestationsEnabled', currentUser.role)
      && currentUser.crmPrestationsEnabled !== false
      ? ['Résume les commandes et prestations en cours.']
      : []),
  ];
  if (quickQuestions.length === 0) quickQuestions.push('Fais un point sur mes devis et ventes récents.');
  const hasGeminiKey = !!currentUser && !!getUserGeminiKey(currentUser.id);

  useEffect(() => {
    endOfMessagesRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, sending]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setIsOpen(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    inputRef.current?.focus();
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen]);

  if (!hasCrmRole || !currentUser) return null;

  const appendMessage = (role: ChatMessage['role'], text: string) => {
    setMessages(previous => [...previous, {
      id: `${role}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      role,
      text,
      time: nowTime(),
    }]);
  };

  const handleSend = async (question = input) => {
    const query = question.trim();
    if (!query || sending || !hasGeminiKey) return;
    if (crmLoading) {
      appendMessage('assistant', 'Les données CRM sont encore en cours de chargement. Réessayez dans quelques instants.');
      return;
    }

    const history = messages.slice(-8).map(message => ({
      role: message.role === 'user' ? 'user' as const : 'model' as const,
      parts: [{ text: message.text }],
    }));

    setMessages(previous => [...previous, {
      id: `user-${Date.now()}`,
      role: 'user',
      text: query,
      time: nowTime(),
    }]);
    setInput('');
    setSending(true);

    let activeSupplierSnapshot = supplierSnapshot;
    let activeSupplierLoadError = supplierLoadError;

    try {
      if (canReadSupplierInvoices && !supplierLoaded) {
        try {
          activeSupplierSnapshot = await loadCrmSupplierSnapshot();
          activeSupplierLoadError = undefined;
          setSupplierSnapshot(activeSupplierSnapshot);
          setSupplierLoadError(undefined);
          setSupplierLoaded(true);
        } catch (error) {
          activeSupplierLoadError = displayError(error);
          setSupplierLoadError(activeSupplierLoadError);
          setSupplierLoaded(true);
          console.error('Erreur lors du chargement des factures fournisseurs pour Gemini CRM :', error);
        }
      }

      const assistantData: CrmAssistantData = {
        user: {
          id: currentUser.id,
          role: currentUser.role,
          crmFacturationEnabled: currentUser.crmFacturationEnabled,
          crmTiersEnabled: currentUser.crmTiersEnabled,
          crmPrestationsEnabled: currentUser.crmPrestationsEnabled,
          crmCaisseEnabled: currentUser.crmCaisseEnabled,
          crmCommissionsEnabled: currentUser.crmCommissionsEnabled,
          crmStocksEnabled: currentUser.crmStocksEnabled,
          crmMaintenanceEnabled: currentUser.crmMaintenanceEnabled,
          crmSupFacturesEnabled: currentUser.crmSupFacturesEnabled,
        },
        clients,
        quotes,
        sales,
        invoices,
        invoicePayments,
        crmTiers,
        crmPrestations,
        crmCaisse,
        crmCommissions,
        crmArticles,
        crmMaintenance,
        supplierSnapshot: activeSupplierSnapshot,
        supplierLoadError: activeSupplierLoadError,
      };

      const reply = await askCrmAssistant(query, assistantData, history);
      appendMessage('assistant', reply);
    } catch (error) {
      console.error('Erreur lors de la réponse Gemini CRM :', error);
      appendMessage('assistant', `Je n’ai pas pu répondre à votre question : ${displayError(error)}`);
    } finally {
      setSending(false);
    }
  };

  const handleNewConversation = () => {
    setMessages([welcomeMessage(currentUser.name)]);
    setSupplierSnapshot(undefined);
    setSupplierLoadError(undefined);
    setSupplierLoaded(false);
  };

  const openGeminiSettings = () => {
    setIsOpen(false);
    navigate('/crm/parametres-ia');
  };

  return (
    <div className="crm-gemini-assistant">
      {isOpen && (
        <section className="crm-gemini-panel" role="dialog" aria-modal="false" aria-labelledby="crm-gemini-title">
          <header className="crm-gemini-header">
            <div className="crm-gemini-heading">
              <span className="crm-gemini-avatar"><Bot size={20} /></span>
              <div>
                <h2 id="crm-gemini-title">Assistant Gemini CRM</h2>
                <span>Connecté à vos données CRM autorisées</span>
              </div>
            </div>
            <div className="crm-gemini-header-actions">
              <button type="button" className="crm-gemini-icon-button" onClick={handleNewConversation} title="Nouvelle discussion" aria-label="Nouvelle discussion">
                <Plus size={17} />
              </button>
              <button type="button" className="crm-gemini-icon-button" onClick={openGeminiSettings} title="Paramètres Gemini" aria-label="Paramètres Gemini">
                <Settings size={17} />
              </button>
              <button type="button" className="crm-gemini-icon-button" onClick={() => setIsOpen(false)} title="Réduire le chat" aria-label="Réduire le chat">
                <Minimize2 size={17} />
              </button>
              <button type="button" className="crm-gemini-icon-button" onClick={() => setIsOpen(false)} title="Fermer le chat" aria-label="Fermer le chat">
                <X size={19} />
              </button>
            </div>
          </header>

          <div className="crm-gemini-privacy">
            <ShieldCheck size={16} />
            <span>Les noms, références, montants et statuts CRM sont envoyés à Google Gemini via votre clé. Coordonnées et pièces jointes exclues.</span>
          </div>

          {!hasGeminiKey && (
            <div className="crm-gemini-key-notice">
              <KeyRound size={20} />
              <div>
                <strong>Clé Gemini requise</strong>
                <p>Configurez votre clé API pour démarrer une conversation avec l’assistant CRM.</p>
                <button type="button" onClick={openGeminiSettings}>Configurer ma clé</button>
              </div>
            </div>
          )}

          {supplierLoadError && (
            <div className="crm-gemini-data-warning" role="status">
              Les factures fournisseurs n’ont pas pu être chargées. L’assistant pourra tout de même répondre sur les autres données CRM.
            </div>
          )}

          <div className="crm-gemini-messages" role="log" aria-live="polite">
            {messages.map(message => (
              <article key={message.id} className={`crm-gemini-message ${message.role}`}>
                {message.role === 'assistant' ? (
                  <div className="crm-gemini-answer">
                    <DirectorAiResponseViewer content={message.text} />
                  </div>
                ) : (
                  <div className="crm-gemini-question">{message.text}</div>
                )}
                <time>{message.time}</time>
              </article>
            ))}

            {sending && (
              <div className="crm-gemini-thinking" role="status">
                <LoaderCircle size={16} className="crm-gemini-spin" />
                <span>Analyse des données CRM…</span>
              </div>
            )}

            {!sending && messages.length === 1 && hasGeminiKey && (
              <div className="crm-gemini-suggestions">
                <span><Sparkles size={14} /> Suggestions</span>
                {quickQuestions.map(question => (
                  <button type="button" key={question} onClick={() => void handleSend(question)}>
                    {question}
                  </button>
                ))}
              </div>
            )}
            <div ref={endOfMessagesRef} />
          </div>

          <form
            className="crm-gemini-composer"
            onSubmit={event => {
              event.preventDefault();
              void handleSend();
            }}
          >
            <textarea
              ref={inputRef}
              value={input}
              onChange={event => setInput(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  void handleSend();
                }
              }}
              placeholder={hasGeminiKey ? 'Posez une question sur le CRM…' : 'Configurez votre clé Gemini pour écrire.'}
              aria-label="Votre question à Gemini"
              rows={2}
              disabled={!hasGeminiKey || sending}
            />
            <button type="submit" disabled={!hasGeminiKey || sending || !input.trim()} aria-label="Envoyer le message" title="Envoyer">
              <Send size={18} />
            </button>
          </form>
          <div className="crm-gemini-footer">Entrée pour envoyer · Maj+Entrée pour un retour à la ligne</div>
        </section>
      )}

      <button
        type="button"
        className={`crm-gemini-fab${isOpen ? ' open' : ''}`}
        onClick={() => setIsOpen(open => !open)}
        aria-label={isOpen ? 'Fermer le chat Gemini CRM' : 'Ouvrir le chat Gemini CRM'}
        aria-expanded={isOpen}
        title={isOpen ? 'Fermer le chat CRM' : 'Discuter avec Gemini sur le CRM'}
      >
        {isOpen ? <X size={23} /> : <MessageCircle size={24} />}
        {!isOpen && <span>Gemini CRM</span>}
      </button>
    </div>
  );
}

export default CrmGeminiAssistant;
