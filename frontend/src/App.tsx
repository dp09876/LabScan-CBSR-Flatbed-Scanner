import { useEffect, useState } from 'react'
import './App.css'
import axios from 'axios'


function App() {
    const [text, setText] = useState("")

    useEffect(()=>{
        const fetchText = async () => {
            const resp = await axios.get("http://127.0.0.1:5000")
            setText(resp.data)
        }

        fetchText()
    },[])


    return (
        <div>{text}</div>
    )
}

export default App
