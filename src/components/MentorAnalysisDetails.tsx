import type { MentorAnalysis } from '../appTypes'
import { MentorContextDetails } from './MentorContextDetails'

const methods = new Map<MentorAnalysis['method'], string>([
  ['model', 'Modelo analisou os dados'],
  ['rules', 'Consulta direta, sem IA'],
  ['fallback', 'Resposta de contingência'],
])
const reasons = new Map<MentorAnalysis['reason'], string>([
  ['weekly_judgment', 'Este pedido exigia interpretar os dados da semana.'],
  ['factual_lookup', 'Os registros já respondiam à pergunta.'],
  ['not_enough_data', 'Os dados disponíveis não eram suficientes para concluir.'],
  ['output_limit', 'A análise atingiu o limite de resposta.'],
  ['unusable_model_response', 'A resposta do modelo não passou pela validação.'],
  ['model_unavailable', 'O modelo estava indisponível.'],
])
const inputLabels = new Map([
  ['focus', 'Focus Blocker'],
  ['work_timer', 'Work Timer'],
  ['pyxis', 'Pyxis'],
  ['vault_metadata', 'Metadados da Vault'],
])

export function MentorAnalysisDetails({ analysis }: { analysis?: MentorAnalysis }) {
  const method = analysis && methods.get(analysis.method)
  const reason = analysis && reasons.get(analysis.reason)
  const inputs = [...new Set(analysis?.inputs ?? [])].flatMap((input) => {
    const label = inputLabels.get(input)
    return label ? [label] : []
  })

  return (
    <section className="mentor-analysis" aria-label="Como a resposta foi feita">
      <h3>Como a resposta foi feita</h3>
      {method ? (
        <>
          <p><strong>{method}</strong></p>
          {reason && <p>{reason}</p>}
          {analysis?.method !== 'rules' && inputs.length > 0 && <p><b>{analysis?.method === 'fallback' ? 'Dados preparados para a análise:' : 'Dados enviados para a análise:'}</b> {inputs.join(' · ')}</p>}
        </>
      ) : <p>Este turno não registrou como a resposta foi feita.</p>}
      {analysis && <MentorContextDetails analysis={analysis}/>}
    </section>
  )
}
